// Smart Lamp v2.3: a Bluetooth lamp on an Arduino Nano 33 BLE (Sense).
// It is the device under test in Legion's Test Rig demo: the rig toggles it
// over Bluetooth and watches its LED through a camera.
//
// THE DEMO'S BUG IS PLANTED ON PURPOSE, so the demo is repeatable. It is the
// usage log in recordToggle(): see the comment there. It hangs the lamp's
// logic (the LED stops, Bluetooth stops answering) without crashing the
// board, so USB stays up and the rig can reflash it with no one touching it.
// Restore the bug for a retake with: git checkout -- firmware/
//
// Pairing: the lamp takes toggles only after its pairing button (the push
// button on the Tiny Machine Learning Shield) is pressed once since it started.
// Until then it ignores them. The rig reads the paired flag and asks a person
// to press the button.
//
// Rules for any change (the rig depends on them):
// - gatt.h is frozen.
// - Never disable interrupts, never crash, no watchdog: a crash takes USB down
//   and the board then needs a person to double-press reset.

#include <ArduinoBLE.h>
#include "nrf_gpio.h"
#include "gatt.h"

#define FIRMWARE_VERSION "2.3"
#define LOG_SIZE 12  // usage log entries the phone app collects
// The shield's push button is on D13, which is also the orange LED: as the
// shield's own library does, D13 is driven high with its input connected,
// and a press pulls it low (the orange LED goes out while it's held).
#define PAIR_BUTTON 13

// The RGB LED is active-low. White (all three) so a Rev2 board's swapped
// green and blue pins don't matter.
static const int LAMP_PINS[] = {LEDR, LEDG, LEDB};

BLEService lampService(LAMP_SERVICE_UUID);
BLEByteCharacteristic toggleChar(LAMP_TOGGLE_UUID, BLEWrite);
BLECharacteristic stateChar(LAMP_STATE_UUID, BLERead | BLENotify, 4);
BLEByteCharacteristic syncChar(LAMP_SYNC_UUID, BLEWrite);
BLEStringCharacteristic versionChar(LAMP_VERSION_UUID, BLERead, 8);

bool lampOn = false;
uint16_t toggles = 0;
bool paired = false;

struct LogEntry {
  unsigned long at;
  bool on;
};
LogEntry usageLog[LOG_SIZE];
int logCount = 0;
volatile bool logSynced = false;

void setLamp(bool on) {
  lampOn = on;
  for (int pin : LAMP_PINS) digitalWrite(pin, on ? LOW : HIGH);
}

void publishState() {
  uint8_t state[4] = {(uint8_t)(lampOn ? 1 : 0), (uint8_t)(toggles & 0xff), (uint8_t)(toggles >> 8), (uint8_t)(paired ? 1 : 0)};
  stateChar.writeValue(state, sizeof(state));
}

// Keeps the last toggles for the phone app's energy report.
void recordToggle(bool on) {
  usageLog[logCount].at = millis();
  usageLog[logCount].on = on;
  logCount++;
  if (logCount == LOG_SIZE) {
    // v2.3: when the log is full, wait for the phone app to sync it before
    // going on. But the sync arrives over Bluetooth, which is handled by
    // loop(), and loop() is stuck right here: nothing can ever set logSynced.
    // The lamp hangs on its LOG_SIZE-th toggle (the 12th).
    while (!logSynced) delay(1);
    logCount = 0;
    logSynced = false;
  }
}

void onToggle(BLEDevice, BLECharacteristic) {
  if (!paired) return;  // not paired yet: ignored
  toggles++;
  recordToggle(!lampOn);
  setLamp(!lampOn);
  publishState();
  if (Serial) Serial.print("toggle "), Serial.println(toggles);
}

void onSync(BLEDevice, BLECharacteristic) {
  logSynced = true;
  logCount = 0;
}

void onDisconnect(BLEDevice) {
  BLE.advertise();
}

void setup() {
  // Lets USB come up before Bluetooth starts (helps uploads find the port).
  delay(2000);
  Serial.begin(115200);
  for (int pin : LAMP_PINS) pinMode(pin, OUTPUT);
  setLamp(false);
  pinMode(PAIR_BUTTON, OUTPUT);
  digitalWrite(PAIR_BUTTON, HIGH);
  nrf_gpio_cfg(digitalPinToPinName(PAIR_BUTTON), NRF_GPIO_PIN_DIR_OUTPUT, NRF_GPIO_PIN_INPUT_CONNECT,
               NRF_GPIO_PIN_PULLUP, NRF_GPIO_PIN_S0S1, NRF_GPIO_PIN_NOSENSE);

  if (!BLE.begin()) {
    // No Bluetooth: blink red slowly, but keep USB alive for a reflash.
    while (true) {
      digitalWrite(LEDR, LOW);
      delay(500);
      digitalWrite(LEDR, HIGH);
      delay(500);
    }
  }
  BLE.setLocalName(LAMP_NAME);
  BLE.setAdvertisedService(lampService);
  lampService.addCharacteristic(toggleChar);
  lampService.addCharacteristic(stateChar);
  lampService.addCharacteristic(syncChar);
  lampService.addCharacteristic(versionChar);
  BLE.addService(lampService);
  toggleChar.setEventHandler(BLEWritten, onToggle);
  syncChar.setEventHandler(BLEWritten, onSync);
  BLE.setEventHandler(BLEDisconnected, onDisconnect);
  versionChar.writeValue(FIRMWARE_VERSION);
  publishState();
  BLE.advertise();
}

// A press held for 50 ms pairs the lamp (debounced).
void checkPairButton() {
  static bool wasDown = false;
  static unsigned long downSince = 0;
  bool down = nrf_gpio_pin_read(digitalPinToPinName(PAIR_BUTTON)) == 0;
  if (down && !wasDown) downSince = millis();
  wasDown = down;
  if (down && !paired && millis() - downSince >= 50) {
    paired = true;
    publishState();
    if (Serial) Serial.println("paired");
  }
}

void loop() {
  BLE.poll();
  checkPairButton();
}
