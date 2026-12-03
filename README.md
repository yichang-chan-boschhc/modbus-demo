# Modbus RTU Demo

Independent browser-based Modbus RTU Master for Chrome or Edge Web Serial.

Supports:

- Function 03: Read Holding Registers
- Function 04: Read Input Registers
- Function 06: Write Single Register
- Function 16: Write Multiple Registers
- Automatic Modbus CRC-16
- 80 ms response framing delay
- CRC, Slave ID, and exception validation
- Register decoding as HEX, unsigned, and signed
- Configurable auto polling

Run locally:

```powershell
python -m http.server 8001
```

Open `http://localhost:8001`.
