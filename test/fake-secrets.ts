// Synthetic, token-shaped fixtures, built at runtime from parts so that no source line holds a complete
// provider-format secret: GitHub push protection would block the push (test/push-protection.test.ts guards this).
// None of these is a real credential. Add new token-shaped fixtures here, split the same way.
const parts = (...pieces: string[]) => pieces.join("");

export const FAKE = {
  openai: parts("sk-", "proj-", "AbCdEf0123456789xyzQ"),
  awsKeyId: parts("AKIA", "IOSFODNN7EXAMPLE"),
  awsKeyId2: parts("AKIA", "J3XAMPLE4KEYID12"),
  awsSecret: parts("wJalrXUtnFEMI/K7MDENG", "/bPxRfiCYEXAMPLEKEY"),
  github: parts("gh", "p_", "16C7e42F292c6912E7710c838347Ae178B4a"),
  githubOauth: parts("gh", "o_", "16C7e42F292c6912E7710c838347Ae178B4b"),
  githubPat: parts("github", "_pat_", "11ABCDEFG0123456789_abcdefghijklmnop"),
  slack: parts("xox", "b-", "123456789012-1234567890123-", "AbCdEfGhIjKlMnOpQrStUvWx"),
  jwt: parts("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0In0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
  privateKey: parts("-----BEGIN ", "OPENSSH PRIVATE ", "KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----"),
  stripe: parts("rk", "_live_", "51Habcdefghij"),
  google: parts("AI", "za", "SyFakeFakeFakeFakeFakeFakeFake12345"),
  /** Telegram bot tokens: `<bot id>:AA…`. */
  telegram: parts("7012345678", ":", "AA", "Hfake_Bot-Token_value_0123456789ab"),
  telegramTest: parts("123456789", ":", "AA", "F-fake_TOKEN-for-tests-only_xyz"),
};
