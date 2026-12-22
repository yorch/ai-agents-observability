import { createPrivateKey, type KeyObject } from 'node:crypto';

/**
 * Load the App's private key from GITHUB_APP_PRIVATE_KEY (base64 of the PEM).
 *
 * GitHub's download is PKCS#1 (`BEGIN RSA PRIVATE KEY`), which jose's
 * `importPKCS8` and WebCrypto both reject. `createPrivateKey` takes PKCS#1 and
 * PKCS#8, so the file works as downloaded and a converted key keeps working.
 */
export function loadAppPrivateKey(base64Pem: string): KeyObject {
  const key = createPrivateKey(Buffer.from(base64Pem, 'base64').toString('utf-8'));
  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error('GitHub App private key is not an RSA key');
  }
  return key;
}
