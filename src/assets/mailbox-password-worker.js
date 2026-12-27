let scoreModule;
let passwordBytes;
const encoder = new TextEncoder();

// The module uses UTC time for date patterns. Anchor it to a monotonic clock.
const imports = {
  zxcvbn: { unix_time_milliseconds_imported: () => BigInt(Math.floor(performance.timeOrigin + performance.now())) },
  password: {
    read_password(pointer, length) {
      new Uint8Array(scoreModule.memory.buffer, pointer, length).set(passwordBytes);
    },
  },
};

let loading;
self.addEventListener("message", async ({ data: { revision, password } }) => {
  try {
    loading ??= WebAssembly.instantiateStreaming(fetch("./mailbox-password-score.wasm"), imports);
    const { instance } = await loading;
    scoreModule = instance.exports;
    passwordBytes = encoder.encode(password);
    const score = scoreModule.password_score(passwordBytes.length);
    self.postMessage({ revision, score });
  } catch {
    self.postMessage({ revision, unavailable: true });
  } finally {
    passwordBytes?.fill(0);
    passwordBytes = undefined;
  }
});
