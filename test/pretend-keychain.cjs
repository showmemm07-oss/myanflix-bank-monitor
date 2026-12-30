// Keeps the keychain of the person who runs the tests out of them. This one
// only turns the bits around, so a test can still see that a PIN is not saved
// the way it was typed.
module.exports = app =>
  app.evaluate(({ safeStorage }) => {
    const turn = bytes => Buffer.from(bytes.map(byte => byte ^ 0x5a));
    safeStorage.isAsyncEncryptionAvailable = async () => true;
    safeStorage.encryptStringAsync = async text => turn(Buffer.from(text));
    safeStorage.decryptStringAsync = async bytes => ({ result: turn(bytes).toString() });
  });
