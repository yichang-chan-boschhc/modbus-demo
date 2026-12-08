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
- Polling Scan defaults to a 500 ms timeout and a 100 ms delay between requests
  (both configurable), and retries each timed-out Slave ID once. The result
  indicates whether a retry was needed. Timeout starts after the serial write
  completes. Scanning many unused IDs will take longer because of the retry.
- Polling Scan flags a possible duplicate ID when two valid matching replies to
  the first request are received before the next request. Replies in the same
  serial read are handled separately. Retried requests are excluded because a
  delayed first reply cannot be distinguished from the retry's reply. Colliding
  or identical simultaneous replies may not be detected; CRC errors also have
  other causes, so a warning is not conclusive.

Run locally:

```powershell
python -m http.server 8001
```

Open `http://localhost:8001`.
