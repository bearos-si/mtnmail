# Mailbox password strength check

The mailbox form runs the same version of `zxcvbn` as BearMail's Stalwart build. The worker loads the compiled estimator only when it has a password to score. Stalwart validates the password when the form is submitted.

When updating the Stalwart estimator, update the pinned version and lockfile here, then rebuild the checked-in WebAssembly file. Run these commands from the repository root with Rust 1.97.1, its `wasm32-unknown-unknown` target, and LLVM's `wasm-ld`.

```sh
cargo build --locked --release --target wasm32-unknown-unknown \
  --manifest-path tools/mailbox-password-score/Cargo.toml
wasm-ld --no-entry --strip-all --export=password_score \
  tools/mailbox-password-score/target/wasm32-unknown-unknown/release/libmailbox_password_score.a \
  -o src/assets/mailbox-password-score.wasm
```
