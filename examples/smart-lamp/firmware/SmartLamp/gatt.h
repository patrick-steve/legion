// Smart Lamp's Bluetooth layout. FROZEN: the rig and phones cache it, so a fix
// changes the lamp's logic, never these names, UUIDs or properties.
#pragma once

#define LAMP_NAME "Smart Lamp"
#define LAMP_SERVICE_UUID "6e1a0001-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
// Write any byte: the lamp toggles.
#define LAMP_TOGGLE_UUID "6e1a0002-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
// Read / notify, 4 bytes: [on (0/1), toggles low byte, toggles high byte,
// paired (0/1): the lamp's pairing button was pressed since it started].
#define LAMP_STATE_UUID "6e1a0003-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
// Write any byte: the phone app has copied the usage log, so it can be cleared.
#define LAMP_SYNC_UUID "6e1a0004-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
// Read: firmware version, e.g. "2.3".
#define LAMP_VERSION_UUID "6e1a0005-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
