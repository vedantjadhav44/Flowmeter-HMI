/* Standalone Browser Demo Simulator (Zero Backend Required)
 * Intercepts WebSocket, fetch, and XHR so the HMI runs interactively on any static host.
 */
(() => {
	const FLOW_UNITS = ['M3/HR', 'LPS', 'LPM', 'LPH', 'GPMus', 'GPMuk'];
	const TOT_UNITS = ['M3', 'Liters', 'Gallon', 'Gal UK'];
	const OP_MODES = ['Totalizer', 'Batch Control', 'Pulse Control', 'Rate Switch'];
	const FLOW_FROM_LPM = { 0: 0.06, 1: 1 / 60, 2: 1, 3: 60, 4: 1 / 3.785411784, 5: 1 / 4.54609 };
	const TOT_FROM_L = { 0: 0.001, 1: 1, 2: 1 / 3.785411784, 3: 1 / 4.54609 };

	const METERS = {
		'192.168.1.25': { tag: 'FM-01', label: 'FM-01 (Main Feed)', op_mode_idx: 0, base_flow_lpm: 42.5, total_liters: 1284.650, relay1_sp: 45.0, relay2_sp: 80.0, healthy: true },
		'192.168.1.26': { tag: 'FM-02', label: 'FM-02 (Cooling Loop)', op_mode_idx: 3, base_flow_lpm: 68.4, total_liters: 4912.150, relay1_sp: 60.0, relay2_sp: 90.0, healthy: true },
		'192.168.1.27': { tag: 'FM-03', label: 'FM-03 (DI Water Skid)', op_mode_idx: 1, base_flow_lpm: 19.8, total_liters: 815.400, relay1_sp: 25.0, relay2_sp: 50.0, healthy: true },
		'192.168.1.28': { tag: 'FM-04', label: 'FM-04 (CIP Return)', op_mode_idx: 2, base_flow_lpm: 0.0, total_liters: 2340.800, relay1_sp: 30.0, relay2_sp: 70.0, healthy: false }
	};
	const activeIp = METERS[new URLSearchParams(location.search).get('ip')] ? new URLSearchParams(location.search).get('ip') : '192.168.1.25';
	const activeMeter = METERS[activeIp];

	const setTag = () => {
		const tagEl = document.getElementById('hdr_tag');
		if (tagEl) tagEl.textContent = activeMeter.label;
	};
	setTag();
	document.addEventListener('DOMContentLoaded', setTag);

	const state = {
		bootMs: Date.now(),
		adminPin: 'admin123',
		flow_unit_idx: 2,   // LPM
		total_unit_idx: 1,  // Liters
		op_mode_idx: activeMeter.op_mode_idx,
		scale_factor: 1.000,
		base_flow_lpm: activeMeter.base_flow_lpm,
		total_liters: activeMeter.total_liters,
		batch_liters: 12.400,
		relay1_sp: activeMeter.relay1_sp,
		relay2_sp: activeMeter.relay2_sp,
		relay1_mode: 0,
		relay2_mode: 0,
		relay1_override: -1,
		relay2_override: -1,
		modbus_rtu: { baud_rate: 9600, slave_id: 1 },
		log_interval: 60,
		modbus_tcp: { enabled: true, port: 502, unit_id: 1 },
		bacnet: { enabled: false, port: 47808, device_id: 10001 },
		mqtt: {
			enabled: false,
			broker: 'broker.hivemq.com',
			port: 1883,
			user: '',
			pass: '',
			topic: 'flowmeter/data',
			sparkplug_en: false,
			sp_group: 'Plant-A',
			sp_node: activeMeter.tag
		},
		shift_report: {
			enabled: true,
			shift_mode: 0,
			webhook_url: '',
			current_shift: 'Shift A (06:00-14:00)',
			current_volume: 642.810,
			avg_flow: 41.920,
			peak_flow: 54.310,
			relay1_trips: 3,
			relay2_trips: 0
		},
		wifi: {
			ssid: 'Plant-OT-WiFi',
			ip: activeIp,
			rssi: -54,
			ap_ssid: 'FLOWLINK_AP',
			connected: true
		},
		fleet: Object.entries(METERS)
			.filter(([ip]) => ip !== activeIp)
			.map(([ip, m]) => ({
				id: m.label,
				ip,
				mode: OP_MODES[m.op_mode_idx],
				flow: m.base_flow_lpm,
				fu: 'LPM',
				tot: m.total_liters,
				tu: 'Liters',
				r1: m.base_flow_lpm >= m.relay1_sp,
				r2: m.base_flow_lpm >= m.relay2_sp,
				ok: m.healthy
			}))
	};

	let lastTick = Date.now();
	function stepSim() {
		const now = Date.now();
		const dt = Math.max(0.05, (now - lastTick) / 1000);
		lastTick = now;
		const t = now / 1000;
		const wave = Math.sin(t * 0.45) * 3.8 + Math.sin(t * 1.3) * 1.1 + (Math.random() - 0.5) * 0.45;
		const flowLpm = activeMeter.healthy ? Math.max(0, state.base_flow_lpm + wave) : 0;
		const dLiters = (flowLpm / 60) * dt;
		state.total_liters += dLiters;
		state.shift_report.current_volume += dLiters;
		if (state.op_mode_idx === 1) {
			state.batch_liters = (state.batch_liters + dLiters) % 50;
		}
		return flowLpm;
	}

	function fmtUptime(ms) {
		const s = Math.floor(ms / 1000);
		const hh = String(Math.floor(s / 3600)).padStart(2, '0');
		const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
		const ss = String(s % 60).padStart(2, '0');
		return `${hh}:${mm}:${ss}`;
	}

	function fmtNow() {
		const d = new Date();
		const pad = n => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	}

	function buildFlowmeterPayload() {
		const flowLpm = stepSim();
		const flowRate = +(flowLpm * (FLOW_FROM_LPM[state.flow_unit_idx] || 1) * state.scale_factor).toFixed(3);
		const totConv = TOT_FROM_L[state.total_unit_idx] || 1;
		const totalFlow = +(state.total_liters * totConv * state.scale_factor).toFixed(3);
		const batchVal = +(state.batch_liters * totConv).toFixed(3);

		const r1Auto = state.relay1_mode === 0 ? flowRate >= state.relay1_sp : totalFlow >= state.relay1_sp;
		const r2Auto = state.relay2_mode === 0 ? flowRate >= state.relay2_sp : totalFlow >= state.relay2_sp;
		const r1 = state.relay1_override === -1 ? r1Auto : state.relay1_override === 1;
		const r2 = state.relay2_override === -1 ? r2Auto : state.relay2_override === 1;

		return {
			type: 'flowmeter',
			flow_rate: flowRate,
			total_flow: totalFlow,
			flow_unit: FLOW_UNITS[state.flow_unit_idx] || 'LPM',
			total_unit: TOT_UNITS[state.total_unit_idx] || 'Liters',
			flow_unit_idx: state.flow_unit_idx,
			total_unit_idx: state.total_unit_idx,
			scale_factor: state.scale_factor,
			op_mode: OP_MODES[state.op_mode_idx] || 'Totalizer',
			op_mode_idx: state.op_mode_idx,
			batch_value: batchVal,
			relay1_sp: state.relay1_sp,
			relay2_sp: state.relay2_sp,
			relay1_status: r1,
			relay2_status: r2,
			relay1_mode: state.relay1_mode,
			relay2_mode: state.relay2_mode,
			relay1_override: state.relay1_override,
			relay2_override: state.relay2_override,
			mbtcp_active: state.modbus_tcp.enabled,
			mbtcp_port: state.modbus_tcp.port,
			bacnet_active: state.bacnet.enabled,
			healthy: activeMeter.healthy,
			uptime: fmtUptime(Date.now() - state.bootMs),
			time: fmtNow()
		};
	}

	function buildCsv() {
		const header = 'Timestamp,Flow Rate,Total Flow,Flow Unit,Total Unit,Event,Mode,Relay1,Relay2';
		const rows = [header];
		const now = Date.now();
		let tot = state.total_liters - 18.5;
		for (let i = 15; i >= 0; i--) {
			const ts = new Date(now - i * 60000);
			const pad = n => String(n).padStart(2, '0');
			const stamp = `${ts.getFullYear()}-${pad(ts.getMonth() + 1)}-${pad(ts.getDate())} ${pad(ts.getHours())}:${pad(ts.getMinutes())}:00`;
			const fl = +(39.5 + Math.sin(i * 0.6) * 5.8).toFixed(3);
			tot += fl / 60;
			const r1 = fl >= state.relay1_sp ? 'ON' : 'OFF';
			const r2 = fl >= state.relay2_sp ? 'ON' : 'OFF';
			const ev = r1 === 'ON' ? 'DO1 High Trip' : 'Routine Log';
			rows.push(`${stamp},${fl.toFixed(3)},${tot.toFixed(3)},LPM,Liters,${ev},${OP_MODES[state.op_mode_idx]},${r1},${r2}`);
		}
		return rows.join('\n');
	}

	// Mock WebSocket
	class DemoWebSocket {
		constructor(url) {
			this.url = url;
			this.readyState = 0; // CONNECTING
			setTimeout(() => {
				this.readyState = 1; // OPEN
				if (typeof this.onopen === 'function') this.onopen({ type: 'open' });
			}, 60);
		}
		send(msg) {
			if (this.readyState !== 1) return;
			setTimeout(() => {
				if (this.readyState !== 1 || typeof this.onmessage !== 'function') return;
				if (msg === 'get_flowmeter') {
					this.onmessage({ data: JSON.stringify(buildFlowmeterPayload()) });
				} else if (msg === 'get_analytics') {
					this.onmessage({
						data: JSON.stringify({
							type: 'analytics',
							data: {
								daily_avg: 41.820,
								weekly_avg: 40.315,
								monthly_avg: 39.740,
								peak_flow: 54.310,
								today_total: 642.810,
								week_total: 4218.500
							}
						})
					});
				}
			}, 25);
		}
		close() {
			this.readyState = 3;
			if (typeof this.onclose === 'function') this.onclose({ type: 'close' });
		}
	}
	DemoWebSocket.CONNECTING = 0;
	DemoWebSocket.OPEN = 1;
	DemoWebSocket.CLOSING = 2;
	DemoWebSocket.CLOSED = 3;
	window.WebSocket = DemoWebSocket;

	// Mock fetch
	const jsonResp = (obj, status = 200) =>
		new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

	window.fetch = async (input, init = {}) => {
		const url = typeof input === 'string' ? input : input.url;
		const path = url.split('?')[0];
		const method = (init.method || 'GET').toUpperCase();
		let body = {};
		if (init.body && typeof init.body === 'string' && init.body.trim().startsWith('{')) {
			try { body = JSON.parse(init.body); } catch (_) {}
		}

		if (path === '/api/auth/verify') {
			const ok = body.password === state.adminPin || body.password === '1234';
			return jsonResp({ authenticated: ok }, ok ? 200 : 401);
		}
		if (path === '/api/auth/change_password') {
			if (body.current_password !== state.adminPin && body.current_password !== '1234') return jsonResp({ ok: false }, 401);
			state.adminPin = body.new_password || state.adminPin;
			return jsonResp({ ok: true });
		}
		if (path === '/report.csv') {
			return new Response(buildCsv(), { status: 200, headers: { 'Content-Type': 'text/csv' } });
		}
		if (path === '/report.json' && method === 'DELETE') {
			return jsonResp({ status: 'cleared' });
		}
		if (path === '/api/totalizer/reset') {
			state.total_liters = 0;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/api/mode/command') {
			if (body.cmd === 2) state.batch_liters = 0;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/api/automation/relays/override') {
			if (body.r1_override !== undefined) state.relay1_override = body.r1_override;
			if (body.r2_override !== undefined) state.relay2_override = body.r2_override;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/api/automation/relays') {
			if (body.r1_sp !== undefined) state.relay1_sp = +body.r1_sp;
			if (body.r2_sp !== undefined) state.relay2_sp = +body.r2_sp;
			if (body.r1_mode !== undefined) state.relay1_mode = +body.r1_mode;
			if (body.r2_mode !== undefined) state.relay2_mode = +body.r2_mode;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/api/automation/modbus_tcp') {
			if (method === 'POST') Object.assign(state.modbus_tcp, body);
			return jsonResp(state.modbus_tcp);
		}
		if (path === '/api/automation/bacnet') {
			if (method === 'POST') Object.assign(state.bacnet, body);
			return jsonResp(state.bacnet);
		}
		if (path === '/mqttConfig.json') {
			return jsonResp(state.mqtt);
		}
		if (path === '/mqttConfig') {
			Object.assign(state.mqtt, body);
			return jsonResp({ status: 'ok' });
		}
		if (path === '/api/fleet.json') {
			state.fleet.forEach(p => {
				p.flow = p.ok ? Math.max(0, +(p.flow + (Math.random() - 0.5) * 0.4).toFixed(3)) : 0;
			});
			return jsonResp({ peers: state.fleet });
		}
		if (path === '/api/automation/shift_report') {
			if (method === 'POST') Object.assign(state.shift_report, body);
			return jsonResp(state.shift_report);
		}
		if (path === '/api/automation/shift_report/test') {
			return jsonResp({ status: 'sent' });
		}
		if (path === '/api/settings/meter') {
			if (body.flow_unit !== undefined) state.flow_unit_idx = +body.flow_unit;
			if (body.total_unit !== undefined) state.total_unit_idx = +body.total_unit;
			if (body.op_mode !== undefined) state.op_mode_idx = +body.op_mode;
			if (body.scale_factor !== undefined) state.scale_factor = +body.scale_factor;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/modbusConfig.json') {
			return jsonResp(state.modbus_rtu);
		}
		if (path === '/modbusConfig') {
			Object.assign(state.modbus_rtu, body);
			return jsonResp({ status: 'ok' });
		}
		if (path === '/logInterval.json') {
			return jsonResp({ interval: state.log_interval });
		}
		if (path === '/setLogInterval') {
			state.log_interval = +body.interval || 60;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/apSSID.json') {
			return jsonResp({ ssid: state.wifi.ap_ssid });
		}
		if (path === '/api/settings/ap_creds') {
			if (body.ssid) state.wifi.ap_ssid = body.ssid;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/wifiConnectInfo.json') {
			return jsonResp({
				ap: state.wifi.connected ? state.wifi.ssid : '',
				ssid: state.wifi.connected ? state.wifi.ssid : '',
				ip: state.wifi.connected ? state.wifi.ip : '0.0.0.0',
				rssi: state.wifi.rssi
			});
		}
		if (path === '/api/wifi/scan') {
			return jsonResp([
				{ ssid: 'Plant-OT-WiFi', rssi: -54, auth: 'WPA2' },
				{ ssid: 'ControlRoom-5G', rssi: -63, auth: 'WPA2' },
				{ ssid: 'Guest-Lab', rssi: -78, auth: 'WPA2' }
			]);
		}
		if (path === '/wifiConnect.json') {
			const h = init.headers || {};
			state.wifi.ssid = h['my-connect-ssid'] || state.wifi.ssid;
			state.wifi.connected = true;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/wifiConnectStatus') {
			return jsonResp({ wifi_connect_status: 3 });
		}
		if (path === '/wifiDisconnect.json') {
			state.wifi.connected = false;
			return jsonResp({ status: 'ok' });
		}
		if (path === '/OTAstatus') {
			return jsonResp({ ota_update_status: 0, compile_time: '12:00:00', compile_date: 'Demo Build' });
		}
		if (path === '/syncTime') {
			return jsonResp({ status: 'ok' });
		}

		return jsonResp({ status: 'ok' });
	};

	// Mock XMLHttpRequest for simulated OTA upload progress
	const OrigXHR = window.XMLHttpRequest;
	window.XMLHttpRequest = function () {
		let method = 'GET', url = '';
		const xhr = {
			upload: {},
			status: 200,
			responseText: '{"status":"ok","ota_update_status":1}',
			open(m, u) { method = m; url = u; },
			send() {
				if (url.includes('/OTAupdate')) {
					let pct = 0;
					const t = setInterval(() => {
						pct += 25;
						if (typeof xhr.upload.onprogress === 'function') {
							xhr.upload.onprogress({ lengthComputable: true, loaded: pct, total: 100 });
						}
						if (pct >= 100) {
							clearInterval(t);
							if (typeof xhr.onload === 'function') xhr.onload();
						}
					}, 120);
					return;
				}
				const real = new OrigXHR();
				real.open(method, url);
				real.onload = () => { xhr.status = real.status; xhr.responseText = real.responseText; if (xhr.onload) xhr.onload(); };
				real.send();
			}
		};
		return xhr;
	};
})();
