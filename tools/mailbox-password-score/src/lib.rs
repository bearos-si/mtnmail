#[link(wasm_import_module = "password")]
extern "C" {
    fn read_password(destination: *mut u8, length: usize);
}

#[no_mangle]
pub extern "C" fn password_score(length: usize) -> u32 {
    let mut bytes = vec![0; length];
    // The worker copies the UTF-8 bytes into this buffer synchronously.
    unsafe { read_password(bytes.as_mut_ptr(), bytes.len()) };
    let score = std::str::from_utf8(&bytes)
        .map_or(0, |password| zxcvbn::zxcvbn(password, &[]).score() as u32);
    bytes.fill(0);
    score
}
