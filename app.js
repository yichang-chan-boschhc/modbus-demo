const $ = (id) => document.getElementById(id);
const state = {
  port: null, reader: null, writer: null, reading: false,
  mode: "read", rx: [], frameTimer: null, pollTimer: null,
  scanRunning: false, scanSlave: null, scanStarted: 0, scanTimer: null,
  scanNextTimer: null, scanBusy: false, scanGeneration: 0, scanRetrying: false,
  scanEnd: 0, scanTimeoutMs: 0, scanDelayMs: 0, scanRequestBody: [],
  scanObserveSlave: null,
  dataLog: [], lastLogTime: null,
  remote: { power: 0, mode: 0, fan: 5, setTemp: 28, roomTemp: 28 },
  remotePollTimer: null, remotePollBusy: false,
  remotePollQueue: [], remotePollActiveId: null, remotePollTimeout: null,
  controlBusy: false, controlExpected: null, controlTimeout: null, resumeRemotePoll: false,
  registerScanRunning: false, registerScanAddress: 0, registerScanStarted: 0,
  registerScanTimer: null, registerScanNextTimer: null,
  registerScanBusy: false, registerScanAddresses: []
};
const ports = [];
const fanValuesByMode = {
  0: [5, 4, 3, 1, 7],
  1: [1, 7],
  2: [4, 3, 1, 7],
  3: [5, 1, 7],
  4: [5, 4, 3, 1, 7]
};

const toHex = (bytes) => [...bytes].map((v) => v.toString(16).padStart(2, "0").toUpperCase()).join(" ");
const now = () => new Date().toLocaleTimeString("zh-TW", { hour12: false, fractionalSecondDigits: 3 });

function crc16(data) {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc;
}

function withCrc(data) {
  const crc = crc16(data);
  return new Uint8Array([...data, crc & 0xff, (crc >> 8) & 0xff]);
}

function notice(message, error = false) {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
}

function appendLog(id, data) {
  $(id).value += `${new Date().toLocaleString("zh-TW", { hour12: false })}  ${toHex(data)}\n`;
  $(id).scrollTop = $(id).scrollHeight;
  recordDataLog(id === "requestLog" ? "Request" : "Response", data);
}

function recordDataLog(direction, bytes) {
  const timestamp = new Date();
  const interval = state.lastLogTime ? Math.max(0, timestamp - state.lastLogTime) : null;
  state.lastLogTime = timestamp;
  const frame = new Uint8Array(bytes);
  const received = frame.length >= 4 ? frame.at(-2) | (frame.at(-1) << 8) : null;
  const crcValid = received === null ? "--" : crc16(frame.slice(0, -2)) === received ? "有效" : "無效";
  state.dataLog.push({
    number: state.dataLog.length + 1,
    timestamp: timestamp.toISOString(),
    interval,
    direction,
    slave: frame[0] ?? "",
    functionCode: frame[1] === undefined ? "" : frame[1].toString(16).padStart(2, "0").toUpperCase(),
    crc: crcValid,
    hex: toHex(frame)
  });
  renderDataLog();
}

function renderDataLog() {
  $("logCount").textContent = `共 ${state.dataLog.length} 筆`;
  $("dataLogRows").innerHTML = state.dataLog.length ? state.dataLog.map((entry) =>
    `<tr><td>${entry.number}</td><td>${new Date(entry.timestamp).toLocaleString("zh-TW",{hour12:false})}</td><td>${entry.interval ?? "首筆"}</td><td>${entry.direction}</td><td>${entry.slave}</td><td>${entry.functionCode}</td><td>${entry.crc}</td><td>${entry.hex}</td></tr>`
  ).join("") : '<tr><td colspan="8">尚未記錄資料</td></tr>';
}

function integer(id, label, min, max) {
  const value = Number($(id).value);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必須介於 ${min}-${max}`);
  }
  return value;
}

function currentRequest(slaveOverride = null) {
  const slave = slaveOverride ?? integer("slaveId", "Slave ID", 1, 247);
  const fc = Number($("functionCode").value);
  const addressText = $("startAddress").value;
  const address = parseInt(addressText, 16);
  if (!/^[0-9a-f]{1,4}$/i.test(addressText)) {
    throw new Error("Start Address 必須為 1-4 位 HEX");
  }
  const head = [slave, fc, (address >> 8) & 255, address & 255];
  if (fc === 3 || fc === 4) {
    const quantity = integer("quantity", "Quantity", 1, 125);
    return withCrc([...head, (quantity >> 8) & 255, quantity & 255]);
  }
  if (fc === 6) {
    const value = parseInt($("registerValue").value, 16);
    if (!/^[0-9a-f]{1,4}$/i.test($("registerValue").value)) throw new Error("Register Value 必須為 1-4 位 HEX");
    return withCrc([...head, (value >> 8) & 255, value & 255]);
  }
  const values = $("registerValues").value.trim().split(/\s+/).map((v) => parseInt(v, 16));
  if (!values.length || values.length > 123 || values.some((v) => !Number.isInteger(v) || v < 0 || v > 65535)) {
    throw new Error("請輸入 1-123 個 4 位 HEX 暫存器值");
  }
  return withCrc([...head, (values.length >> 8) & 255, values.length & 255, values.length * 2,
    ...values.flatMap((v) => [(v >> 8) & 255, v & 255])]);
}

function buildScanRequest(slave) {
  const fc = Number($("scanFunctionCode").value);
  const address = integer("scanAddress", "Start Address", 0, 65535);
  const quantity = integer("scanQuantity", "Quantity", 1, 125);
  return withCrc([slave, fc, (address >> 8) & 255, address & 255, (quantity >> 8) & 255, quantity & 255]);
}

function updateFrame() {
  try {
    $("requestFrame").value = toHex(currentRequest());
    notice("已更新 Modbus RTU Request");
  } catch (error) {
    $("requestFrame").value = "";
    notice(error.message, true);
  }
}

async function sendFrame(frame, onWrite = null) {
  appendLog("requestLog", frame);
  if (!state.writer) throw new Error("請先連接串口；封包已先記錄在 Request");
  if (onWrite) onWrite();
  await state.writer.write(frame);
}

async function sendRequest() {
  try {
    await sendFrame(currentRequest());
    notice("已送出 Modbus Request");
  } catch (error) {
    notice(error.message, true);
  }
}

function expectedLength(data) {
  if (data.length < 2) return 0;
  if (data[1] & 0x80) return 5;
  if (data[1] === 3 || data[1] === 4) return data.length >= 3 ? data[2] + 5 : 0;
  if (data[1] === 6 || data[1] === 16) return 8;
  return 0;
}

function processRx(value) {
  state.rx.push(...value);
  clearTimeout(state.frameTimer);
  state.frameTimer = null;
  let needed = expectedLength(state.rx);
  while (needed && state.rx.length >= needed) {
    flushResponse(needed);
    needed = expectedLength(state.rx);
  }
  if (state.rx.length) state.frameTimer = setTimeout(flushResponse, 80);
}

function flushResponse(length = state.rx.length) {
  clearTimeout(state.frameTimer);
  state.frameTimer = null;
  if (!state.rx.length) return;
  const frame = new Uint8Array(state.rx.splice(0, length));
  appendLog("responseLog", frame);

  if (state.controlBusy && state.controlExpected &&
      frame.length === 8 &&
      frame.every((byte, index) => byte === state.controlExpected[index])) {
    clearTimeout(state.controlTimeout);
    state.controlBusy = false;
    state.controlExpected = null;
    if (state.resumeRemotePoll && state.mode === "remote" && state.writer) {
      state.resumeRemotePoll = false;
      startRemotePollCycle();
    }
    return;
  }

  if (state.mode === "remote" && decodeRemoteStatus(frame)) return;

  if (state.scanRunning && state.scanSlave !== null) {
    if (observeDuplicateScanResponse(frame)) return;
    finishScanItem(frame);
    return;
  }
  if (state.registerScanRunning) {
    finishRegisterScanItem(frame);
    return;
  }
  decodeResponse(frame);
}

function decodeResponse(frame) {
  const slave = frame[0] ?? 0;
  const fc = frame[1] ?? 0;
  const received = frame.length >= 4 ? frame.at(-2) | (frame.at(-1) << 8) : -1;
  const valid = frame.length >= 4 && crc16(frame.slice(0, -2)) === received && slave === Number($("slaveId").value);
  $("resultSlave").textContent = frame.length ? String(slave) : "--";
  $("resultFunction").textContent = frame.length > 1 ? `0x${fc.toString(16).padStart(2, "0")}` : "--";
  $("resultCrc").textContent = valid ? "有效" : "無效";
  $("resultCrc").style.color = valid ? "#18875b" : "#c83a3a";
  $("decodeStatus").textContent = fc & 0x80 ? "Exception" : valid ? "有效回覆" : "等待有效回覆";
  $("resultBytes").textContent = fc === 3 || fc === 4 ? String(frame[2] ?? 0) : "--";
  if (!valid) return notice("CRC 或 Slave ID 不符", true);
  if (fc & 0x80) return notice(`Modbus Exception: 0x${frame[2].toString(16).padStart(2, "0")}`, true);

  const body = $("registerRows");
  body.innerHTML = "";
  if (fc === 3 || fc === 4) {
    const start = parseInt($("startAddress").value, 16);
    for (let i = 0; i < frame[2]; i += 2) {
      const value = (frame[3 + i] << 8) | frame[4 + i];
      body.insertAdjacentHTML("beforeend", `<tr><td>${start + i / 2}</td><td>${value.toString(16).padStart(4, "0").toUpperCase()}</td><td>${value}</td><td>${value >= 0x8000 ? value - 0x10000 : value}</td></tr>`);
    }
  } else body.innerHTML = '<tr><td colspan="4">寫入回覆有效</td></tr>';
  notice("Modbus 回覆解析完成");
}

function populatePorts(selected = null) {
  const select = $("portSelect");
  select.innerHTML = '<option value="">選擇已授權串口</option>';
  ports.forEach((port, i) => select.add(new Option(describePort(port, i), String(i))));
  if (selected) select.value = String(ports.indexOf(selected));
}

function describePort(port, index) {
  const info = port.getInfo?.() ?? {};
  const usb = info.usbVendorId
    ? `VID ${info.usbVendorId.toString(16).toUpperCase().padStart(4, "0")}` +
      (info.usbProductId ? ` · PID ${info.usbProductId.toString(16).toUpperCase().padStart(4, "0")}` : "")
    : "USB/Serial";
  return `Serial ${index + 1} · ${usb}`;
}

async function refreshGrantedPorts() {
  if (!("serial" in navigator)) return;
  ports.splice(0, ports.length, ...await navigator.serial.getPorts());
  populatePorts();
}

async function choosePort() {
  if (!("serial" in navigator)) return notice("請使用桌面版 Chrome 或 Edge", true);
  try {
    const selected = await navigator.serial.requestPort();
    await refreshGrantedPorts();
    if (!ports.includes(selected)) ports.push(selected);
    populatePorts(selected);
    state.port = selected;
    notice(`已選擇 ${describePort(selected, ports.indexOf(selected))}，正在連線`);
    await openPort();
  } catch (error) {
    if (error.name !== "NotFoundError") notice(error.message, true);
  }
}

async function openPort() {
  try {
    const port = ports[Number($("portSelect").value)] ?? state.port;
    if (!port) throw new Error("請先按 Get 選擇 COM Port");
    await port.open({ baudRate: Number($("baudRate").value), dataBits: 8, parity: "none", stopBits: 1 });
    state.port = port; state.reading = true;
    state.reader = port.readable.getReader(); state.writer = port.writable.getWriter();
    $("connectionBadge").textContent = "已連線"; $("connectionBadge").classList.add("connected");
    $("openPort").disabled = true; $("closePort").disabled = false;
    notice(`已連線 ${$("baudRate").value} 8N1`);
    readLoop();
  } catch (error) { notice(`連線失敗：${error.message}`, true); }
}

async function readLoop() {
  try {
    while (state.reading) {
      const { value, done } = await state.reader.read();
      if (done) break;
      if (value?.length) processRx(value);
    }
  } catch (error) {
    if (state.reading) notice(`接收錯誤：${error.message}`, true);
  }
}

async function closePort() {
  stopPoll(); stopScan(); stopRegisterScan(); stopRemotePolling();
  state.reading = false;
  try {
    await state.reader?.cancel(); state.reader?.releaseLock();
    await state.writer?.close(); state.writer?.releaseLock();
    await state.port?.close();
  } finally {
    state.reader = state.writer = state.port = null;
    $("connectionBadge").textContent = "未連線"; $("connectionBadge").classList.remove("connected");
    $("openPort").disabled = false; $("closePort").disabled = true;
  }
}

function setMode(mode) {
  state.mode = mode;
  ["readTab", "writeTab", "scanTab", "registerScanTab", "logTab", "remoteTab"].forEach((id) => $(id).classList.toggle("active", id.startsWith(mode)));
  const scanning = mode === "scan";
  const registerScanning = mode === "registerScan";
  const logging = mode === "log";
  const remote = mode === "remote";
  document.querySelector(".workspace").classList.toggle("is-scan", scanning);
  $("singleRequestPanel").hidden = scanning || registerScanning || logging || remote;
  $("singleCommandPanel").hidden = scanning || registerScanning || logging || remote;
  $("decodedPanel").hidden = scanning || registerScanning || logging || remote;
  $("scanPanel").hidden = !scanning;
  $("registerScanPanel").hidden = !registerScanning;
  $("dataLogPanel").hidden = !logging;
  $("remotePanel").hidden = !remote;
  if (mode === "read" && ![3, 4].includes(Number($("functionCode").value))) $("functionCode").value = "3";
  if (mode === "write" && ![6, 16].includes(Number($("functionCode").value))) $("functionCode").value = "6";
  updateFields(); updateFrame();
  if (!remote) stopRemotePolling();
}

async function remoteWrite(addressId, value) {
  renderRemote();
  state.resumeRemotePoll = Boolean(state.remotePollTimer);
  clearTimeout(state.remotePollTimer);
  clearTimeout(state.remotePollTimeout);
  state.remotePollTimer = state.resumeRemotePoll ? true : null;
  const pollWasBusy = state.remotePollBusy;
  state.remotePollBusy = false;
  state.remotePollActiveId = null;
  state.remotePollQueue = [];

  if (state.controlBusy) return notice("上一筆控制命令仍在等待回覆，請稍候", true);
  if (pollWasBusy) await new Promise((resolve) => setTimeout(resolve, 80));
  state.controlBusy = true;
  try {
    const slave = integer("remoteSlave", "Slave ID", 1, 247);
    const addressText = $(addressId).value;
    const address = parseInt(addressText, 16);
    if (!/^[0-9a-f]{1,4}$/i.test(addressText)) throw new Error(`${addressId} 必須為 HEX`);
    state.controlExpected = withCrc([slave, 0x06, (address >> 8) & 255, address & 255, (value >> 8) & 255, value & 255]);
    await sendFrame(state.controlExpected);
    state.controlTimeout = setTimeout(() => {
      if (!state.controlBusy) return;
      state.controlBusy = false;
      state.controlExpected = null;
      if (state.resumeRemotePoll && state.mode === "remote" && state.writer) {
        state.resumeRemotePoll = false;
        startRemotePollCycle();
      }
      notice("控制命令已送出，但設備未在 150ms 回覆", true);
    }, 150);
    notice("遙控器命令已送出");
  } catch (error) {
    state.controlBusy = false;
    state.controlExpected = null;
    if (state.resumeRemotePoll && state.mode === "remote" && state.writer) {
      state.resumeRemotePoll = false;
      startRemotePollCycle();
    }
    notice(error.message, true);
  }
}

function renderRemote() {
  const modeNames = ["冷氣", "除濕", "送風", "自動", "暖氣"];
  const fanNames = { 1: "微", 3: "弱", 4: "強", 5: "自動", 7: "靜" };
  $("remoteMode").textContent = modeNames[state.remote.mode];
  $("remoteFan").textContent = fanNames[state.remote.fan] ?? `風速 ${state.remote.fan}`;
  $("remoteSetTemp").textContent = `${state.remote.setTemp} °C`;
  $("remoteRoomTemp").textContent = `${state.remote.roomTemp} °C`;
  $("remotePower").textContent = state.remote.power ? "運轉" : "停止";
  $("remoteSlaveDisplay").textContent = $("remoteSlave").value;
  document.querySelectorAll("[data-mode]").forEach((button) =>
    button.classList.toggle("active", Number(button.dataset.mode) === state.remote.mode));
}

function normalizeRemoteFan() {
  const allowed = fanValuesByMode[state.remote.mode] ?? fanValuesByMode[0];
  if (!allowed.includes(state.remote.fan)) state.remote.fan = allowed[0];
}

function buildRemoteReadRequests() {
  const slave = integer("remoteSlave", "Slave ID", 1, 247);
  const roomTempAddress = parseInt($("addrRoomTemp").value, 16);
  if (!/^[0-9a-f]{1,4}$/i.test($("addrRoomTemp").value)) {
    throw new Error("室內溫度 Address 必須為 HEX");
  }
  return [
    { id: 0x20, frame: withCrc([slave, 0x03, 0x00, 0x20, 0x00, 0x01]) },
    { id: 0x21, frame: withCrc([slave, 0x03, 0x00, 0x21, 0x00, 0x01]) },
    { id: 0x22, frame: withCrc([slave, 0x03, 0x00, 0x22, 0x00, 0x01]) },
    { id: 0x23, frame: withCrc([slave, 0x03, 0x00, 0x23, 0x00, 0x01]) },
    { id: roomTempAddress, frame: withCrc([slave, 0x03, (roomTempAddress >> 8) & 255, roomTempAddress & 255, 0x00, 0x01]) }
  ];
}

function decodeRemoteStatus(frame) {
  if (!state.remotePollTimer || state.remotePollActiveId === null || frame.length !== 7) return false;
  const received = frame.at(-2) | (frame.at(-1) << 8);
  if (frame[0] !== Number($("remoteSlave").value) ||
      frame[1] !== 0x03 || frame[2] !== 2 ||
      crc16(frame.slice(0, -2)) !== received) return false;

  const value = (frame[3] << 8) | frame[4];
  if (state.remotePollActiveId === 0x20) state.remote.power = value & 1;
  if (state.remotePollActiveId === 0x21) state.remote.mode = value;
  if (state.remotePollActiveId === 0x22) state.remote.fan = value;
  if (state.remotePollActiveId === 0x23) state.remote.setTemp = value;
  if (state.remotePollActiveId === parseInt($("addrRoomTemp").value, 16)) {
    state.remote.roomTemp = value;
  }
  normalizeRemoteFan();
  renderRemote();
  $("connectionBadge").textContent = "已連線 · 200 ms 更新";
  clearTimeout(state.remotePollTimeout);
  state.remotePollBusy = false;
  state.remotePollActiveId = null;
  setTimeout(sendNextRemotePoll, 20);
  return true;
}

async function sendNextRemotePoll() {
  if (!state.remotePollTimer || state.remotePollBusy || state.controlBusy ||
      state.mode !== "remote" || !state.writer) return;
  if (!state.remotePollQueue.length) {
    const interval = Math.max(20, Math.min(10000, Number($("remotePollInterval").value) || 200));
    state.remotePollTimer = setTimeout(startRemotePollCycle, interval);
    return;
  }
  const request = state.remotePollQueue.shift();
  state.remotePollActiveId = request.id;
  state.remotePollBusy = true;
  try {
    await sendFrame(request.frame);
    state.remotePollTimeout = setTimeout(() => {
      state.remotePollBusy = false;
      state.remotePollActiveId = null;
      sendNextRemotePoll();
    }, 150);
  } catch (error) {
    state.remotePollBusy = false;
    state.remotePollActiveId = null;
    notice(error.message, true);
  }
}

function startRemotePollCycle() {
  state.remotePollQueue = buildRemoteReadRequests();
  sendNextRemotePoll();
}

function startRemotePolling() {
  stopRemotePolling();
  if (!state.writer) return notice("請先連接串口再開始輪巡", true);
  state.remotePollTimer = true;
  startRemotePollCycle();
  $("startRemotePoll").disabled = true;
  $("stopRemotePoll").disabled = false;
  const interval = Math.max(20, Math.min(10000, Number($("remotePollInterval").value) || 200));
  $("remotePollStatus").textContent = `${interval}ms 輪巡中`;
}

function stopRemotePolling() {
  clearTimeout(state.remotePollTimer);
  clearTimeout(state.remotePollTimeout);
  state.remotePollTimer = null;
  state.remotePollBusy = false;
  state.remotePollActiveId = null;
  state.remotePollQueue = [];
  $("startRemotePoll").disabled = false;
  $("stopRemotePoll").disabled = true;
  $("remotePollStatus").textContent = "輪巡未啟動";
}

function downloadLog() {
  if (!state.dataLog.length) return notice("目前沒有可儲存的 Log", true);
  const format = $("logFormat").value;
  const filename = `Modbus_Log_${new Date().toISOString().replace(/[:.]/g, "-")}.${format}`;
  let content;
  let type;
  if (format === "json") {
    content = JSON.stringify(state.dataLog, null, 2);
    type = "application/json;charset=utf-8";
  } else if (format === "csv") {
    const headers = ["number", "timestamp", "interval", "direction", "slave", "functionCode", "crc", "hex"];
    content = "\uFEFF" + headers.join(",") + "\n" + state.dataLog.map((entry) =>
      headers.map((key) => `"${String(entry[key] ?? "").replaceAll('"', '""')}"`).join(",")
    ).join("\n");
    type = "text/csv;charset=utf-8";
  } else {
    content = state.dataLog.map((entry) =>
      `${entry.timestamp} [${entry.direction}] interval=${entry.interval ?? "first"}ms slave=${entry.slave} function=${entry.functionCode} crc=${entry.crc} ${entry.hex}`
    ).join("\n");
    type = "text/plain;charset=utf-8";
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
  notice(`${format.toUpperCase()} Log 已送出下載，請在瀏覽器下載視窗選擇儲存路徑`);
}

function updateFields() {
  const fc = Number($("functionCode").value);
  $("quantityField").hidden = fc !== 3 && fc !== 4;
  $("valueField").hidden = fc !== 6;
  $("multiValueField").hidden = fc !== 16;
  $("pollButton").disabled = fc !== 3 && fc !== 4;
}

async function startPoll() {
  if (state.pollTimer) return stopPoll();
  const interval = Number($("pollInterval").value);
  if (!interval) return notice("請選擇輪詢間隔", true);
  state.pollTimer = setInterval(sendRequest, interval);
  $("pollButton").textContent = "Stop Poll"; sendRequest();
}

function stopPoll() {
  clearInterval(state.pollTimer); state.pollTimer = null; $("pollButton").textContent = "Start Poll";
}

async function scanNext() {
  if (!state.scanRunning || state.scanSlave === null) return;
  state.scanObserveSlave = null;
  const end = state.scanEnd;
  if (state.scanSlave > end) {
    stopScan(); notice("Polling Scan 完成"); return;
  }
  const slave = state.scanSlave;
  const generation = state.scanGeneration;
  $("scanProgress").textContent = `Scanning ${slave} / ${end}${state.scanRetrying ? " · 重試" : ""}`;
  state.scanBusy = true;
  try {
    await sendFrame(withCrc([slave, ...state.scanRequestBody]), () => {
      state.scanStarted = performance.now();
    });
    if (state.scanRunning && state.scanGeneration === generation && state.scanBusy && state.scanSlave === slave) {
      state.scanTimer = setTimeout(() => finishScanItem(null), state.scanTimeoutMs);
    }
  } catch (error) {
    if (state.scanRunning && state.scanGeneration === generation) {
      stopScan();
      notice(error.message, true);
    }
  }
}

function scanRow(slave) {
  return [...$("scanRows").rows].find((row) => Number(row.cells[0]?.textContent) === slave) ?? null;
}

function validScanResponse(frame, slave) {
  if (frame.length < 5 || frame[0] !== slave) return false;
  const received = frame.at(-2) | (frame.at(-1) << 8);
  const fc = state.scanRequestBody[0];
  const quantity = (state.scanRequestBody[3] << 8) | state.scanRequestBody[4];
  return crc16(frame.slice(0, -2)) === received &&
    ((frame[1] === (fc | 0x80) && frame.length === 5) ||
     (frame[1] === fc && frame[2] === quantity * 2 && frame.length === frame[2] + 5));
}

function observeDuplicateScanResponse(frame) {
  const slave = state.scanObserveSlave;
  if (slave === null || !validScanResponse(frame, slave)) return false;
  const row = scanRow(slave);
  if (row) {
    row.cells[1].innerHTML = '<span class="scan-error">疑似重複 ID（2 次回覆）</span>';
    row.cells[4].textContent += ` | ${toHex(frame)}`;
  }
  state.scanObserveSlave = null;
  return true;
}

function finishScanItem(frame) {
  if (!state.scanRunning || !state.scanBusy) return;
  const slave = state.scanSlave;

  if (frame && frame[0] !== slave) {
    const lateRow = scanRow(frame[0]);
    const received = frame.length >= 4 ? frame.at(-2) | (frame.at(-1) << 8) : -1;
    if (frame.length >= 5 && crc16(frame.slice(0, -2)) === received &&
        lateRow && lateRow.cells[1].textContent.startsWith("逾時")) {
      lateRow.cells[1].innerHTML = '<span class="scan-ok">延遲回覆</span>';
      lateRow.cells[4].textContent = toHex(frame);
    }
    return;
  }
  clearTimeout(state.scanTimer);
  state.scanTimer = null;
  state.scanBusy = false;
  const row = scanRow(slave);
  const elapsed = Math.round(performance.now() - state.scanStarted);
  if (!frame && !state.scanRetrying) {
    state.scanRetrying = true;
    if (row) {
      row.cells[1].innerHTML = '<span class="scan-timeout">逾時，準備重試</span>';
      row.cells[2].textContent = `>${elapsed} ms`;
    }
    state.scanNextTimer = setTimeout(scanNext, state.scanDelayMs);
    return;
  }
  if (row) {
    if (!frame) {
      row.cells[1].innerHTML = '<span class="scan-timeout">逾時（已重試）</span>';
      row.cells[2].textContent = `>${elapsed} ms`;
    } else {
      const valid = validScanResponse(frame, slave);
      if (!valid) {
        row.cells[1].innerHTML = '<span class="scan-error">CRC/ID 錯誤</span>';
      } else if (frame[1] & 0x80) {
        row.cells[1].innerHTML = `<span class="scan-error">Exception 0x${frame[2].toString(16)}</span>`;
      } else {
        row.cells[1].innerHTML = state.scanRetrying
          ? '<span class="scan-ok">回覆（重試）</span>'
          : '<span class="scan-ok">回覆</span>';
        const values = [];
        for (let i = 0; i < frame[2]; i += 2) values.push(((frame[3+i] << 8) | frame[4+i]).toString(16).padStart(4, "0").toUpperCase());
        row.cells[3].textContent = values.join(" ");
      }
      if (valid && !state.scanRetrying) state.scanObserveSlave = slave;
      row.cells[2].textContent = `${elapsed} ms`;
      row.cells[4].textContent = toHex(frame);
    }
  }
  state.scanSlave++;
  state.scanRetrying = false;
  state.scanNextTimer = setTimeout(scanNext, state.scanDelayMs);
}

async function startScan() {
  if (!state.writer) return notice("請先連接串口", true);
  stopPoll();
  let start, end, request;
  try {
    start = integer("scanSlaveStart", "Start Slave ID", 1, 247);
    end = integer("scanSlaveEnd", "End Slave ID", 1, 247);
    if (start > end) throw new Error("Start Slave ID 不可大於 End Slave ID");
    state.scanTimeoutMs = integer("scanTimeout", "Timeout", 20, 5000);
    state.scanDelayMs = integer("scanDelay", "下一筆延遲", 20, 5000);
    request = buildScanRequest(start);
  } catch (error) {
    return notice(error.message, true);
  }
  stopRegisterScan();
  state.scanGeneration++;
  state.scanEnd = end;
  state.scanRequestBody = [...request.slice(1, -2)];
  state.scanRetrying = false;
  state.scanObserveSlave = null;
  $("scanRows").innerHTML = "";
  for (let slave = start; slave <= end; slave++) {
    $("scanRows").insertAdjacentHTML("beforeend", `<tr><td>${slave}</td><td>等待</td><td>--</td><td>--</td><td>--</td></tr>`);
  }
  state.scanRunning = true; state.scanSlave = start;
  $("startScan").disabled = true; $("stopScan").disabled = false;
  scanNext();
}

function stopScan() {
  clearTimeout(state.scanTimer);
  clearTimeout(state.scanNextTimer);
  state.scanTimer = state.scanNextTimer = null;
  state.scanGeneration++;
  state.scanBusy = false;
  state.scanObserveSlave = null;
  state.scanRunning = false; state.scanSlave = null;
  $("startScan").disabled = false; $("stopScan").disabled = true;
}

function parseHexAddress(id, label) {
  const text = $(id).value.trim();
  if (!/^[0-9a-f]{1,4}$/i.test(text)) throw new Error(`${label} 必須為 1-4 位 HEX`);
  return parseInt(text, 16);
}

async function scanNextRegister() {
  if (!state.registerScanRunning || !state.registerScanAddresses.length) {
    stopRegisterScan();
    notice("Register Scan 完成");
    return;
  }
  state.registerScanAddress = state.registerScanAddresses.shift();
  const slave = integer("regScanSlave", "Slave ID", 1, 247);
  const fc = Number($("regScanFunction").value);
  const quantity = integer("regScanQuantity", "Step / Quantity", 1, 125);
  state.registerScanStarted = performance.now();
  state.registerScanBusy = true;
  $("registerScanProgress").textContent =
    `Scanning 0x${state.registerScanAddress.toString(16).padStart(4, "0").toUpperCase()} · remaining ${state.registerScanAddresses.length}`;
  const timeout = integer("regScanTimeout", "Timeout", 100, 5000);
  state.registerScanTimer = setTimeout(() => finishRegisterScanItem(null), timeout);
  const address = state.registerScanAddress;
  try {
    await sendFrame(withCrc([slave, fc, (address >> 8) & 255, address & 255, (quantity >> 8) & 255, quantity & 255]));
  } catch (error) {
    stopRegisterScan();
    notice(error.message, true);
  }
}

function finishRegisterScanItem(frame) {
  if (!state.registerScanBusy) return;
  clearTimeout(state.registerScanTimer);
  state.registerScanBusy = false;
  const address = state.registerScanAddress;
  const elapsed = Math.round(performance.now() - state.registerScanStarted);
  const row = [...$("registerScanRows").rows].find((item) => Number(item.dataset.address) === address);
  if (!row) return;

  if (!frame) {
    row.cells[4].innerHTML = '<span class="scan-timeout">逾時</span>';
    row.cells[5].textContent = `>${elapsed} ms`;
  } else {
    const received = frame.at(-2) | (frame.at(-1) << 8);
    const valid = frame[0] === Number($("regScanSlave").value) &&
      crc16(frame.slice(0, -2)) === received;
    row.cells[6].textContent = toHex(frame);
    row.cells[5].textContent = `${elapsed} ms`;
    if (!valid) {
      row.cells[4].innerHTML = '<span class="scan-error">CRC/ID 錯誤</span>';
    } else if (frame[1] & 0x80) {
      row.cells[4].innerHTML = `<span class="scan-error">Exception 0x${frame[2].toString(16).padStart(2, "0")}</span>`;
    } else {
      const values = [];
      for (let index = 0; index < frame[2]; index += 2) {
        const value = (frame[3 + index] << 8) | frame[4 + index];
        values.push(value);
      }
      row.cells[1].textContent = values.map((value) => value.toString(16).padStart(4, "0").toUpperCase()).join(" ");
      row.cells[2].textContent = values.join(" ");
      row.cells[3].textContent = values.map((value) => value >= 0x8000 ? value - 0x10000 : value).join(" ");
      row.cells[4].innerHTML = '<span class="scan-ok">回覆</span>';
    }
  }
  const gap = integer("regScanDelay", "下一筆延遲", 20, 5000);
  state.registerScanNextTimer = setTimeout(() => {
    state.registerScanNextTimer = null;
    scanNextRegister();
  }, gap);
}

async function startRegisterScan() {
  if (!state.writer) return notice("請先連接串口", true);
  stopPoll();
  stopScan();
  const start = parseHexAddress("regScanStart", "Start Address");
  const end = parseHexAddress("regScanEnd", "End Address");
  const quantity = integer("regScanQuantity", "Step / Quantity", 1, 125);
  if (start > end) return notice("Start Address 不可大於 End Address", true);
  state.registerScanAddresses = [];
  for (let address = start; address <= end; address += quantity) state.registerScanAddresses.push(address);
  $("registerScanRows").innerHTML = state.registerScanAddresses.map((address) =>
    `<tr data-address="${address}"><td>0x${address.toString(16).padStart(4, "0").toUpperCase()}</td><td>--</td><td>--</td><td>--</td><td>等待</td><td>--</td><td>--</td></tr>`
  ).join("");
  state.registerScanRunning = true;
  $("startRegisterScan").disabled = true;
  $("stopRegisterScan").disabled = false;
  scanNextRegister();
}

function stopRegisterScan() {
  clearTimeout(state.registerScanTimer);
  clearTimeout(state.registerScanNextTimer);
  state.registerScanNextTimer = null;
  state.registerScanRunning = false;
  state.registerScanBusy = false;
  state.registerScanAddresses = [];
  $("startRegisterScan").disabled = false;
  $("stopRegisterScan").disabled = true;
}

["slaveId", "quantity", "registerValue", "registerValues"].forEach((id) => $(id).addEventListener("input", updateFrame));
$("functionCode").addEventListener("change", () => { updateFields(); updateFrame(); });
$("startAddress").addEventListener("input", (event) => {
  event.target.value = event.target.value.replace(/[^0-9a-f]/gi, "").slice(0, 4).toUpperCase();
  updateFrame();
});
$("readTab").addEventListener("click", () => setMode("read"));
$("writeTab").addEventListener("click", () => setMode("write"));
$("scanTab").addEventListener("click", () => setMode("scan"));
$("registerScanTab").addEventListener("click", () => setMode("registerScan"));
$("logTab").addEventListener("click", () => setMode("log"));
$("remoteTab").addEventListener("click", () => setMode("remote"));
$("getPorts").addEventListener("click", choosePort);
$("openPort").addEventListener("click", openPort);
$("closePort").addEventListener("click", closePort);
$("sendRequest").addEventListener("click", sendRequest);
$("pollButton").addEventListener("click", startPoll);
$("startScan").addEventListener("click", startScan);
$("stopScan").addEventListener("click", stopScan);
$("startRegisterScan").addEventListener("click", startRegisterScan);
$("stopRegisterScan").addEventListener("click", stopRegisterScan);
["regScanStart", "regScanEnd"].forEach((id) => $(id).addEventListener("input", (event) => {
  event.target.value = event.target.value.replace(/[^0-9a-f]/gi, "").slice(0, 4).toUpperCase();
}));
$("clearLog").addEventListener("click", () => { $("requestLog").value = ""; $("responseLog").value = ""; });
$("saveLog").addEventListener("click", downloadLog);
$("clearDataLog").addEventListener("click", () => {
  state.dataLog.length = 0; state.lastLogTime = null; renderDataLog(); notice("Data Log 已清除");
});
document.querySelectorAll("[data-mode]").forEach((button) => button.addEventListener("click", () => {
  state.remote.mode = Number(button.dataset.mode);
  normalizeRemoteFan();
  remoteWrite("addrMode", state.remote.mode);
}));
$("remotePowerButton").addEventListener("click", () => {
  state.remote.power = state.remote.power ? 0 : 1;
  remoteWrite("addrPower", state.remote.power);
});
$("tempDown").addEventListener("click", () => {
  state.remote.setTemp = Math.max(16, state.remote.setTemp - 1);
  remoteWrite("addrSetTemp", state.remote.setTemp);
});
$("tempUp").addEventListener("click", () => {
  state.remote.setTemp = Math.min(32, state.remote.setTemp + 1);
  remoteWrite("addrSetTemp", state.remote.setTemp);
});
$("fanCycle").addEventListener("click", () => {
  const fanSequence = fanValuesByMode[state.remote.mode] ?? fanValuesByMode[0];
  const currentIndex = fanSequence.indexOf(state.remote.fan);
  state.remote.fan = fanSequence[(currentIndex + 1) % fanSequence.length];
  remoteWrite("addrFan", state.remote.fan);
});
$("remoteSlave").addEventListener("input", renderRemote);
$("startRemotePoll").addEventListener("click", startRemotePolling);
$("stopRemotePoll").addEventListener("click", stopRemotePolling);
$("remotePollInterval").addEventListener("input", () => {
  if (state.remotePollTimer) {
    const interval = Math.max(20, Math.min(10000, Number($("remotePollInterval").value) || 200));
    $("remotePollStatus").textContent = `${interval}ms 輪巡中`;
  }
});
refreshGrantedPorts(); updateFields(); updateFrame(); renderRemote();
