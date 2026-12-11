import type { DatabaseSync } from 'node:sqlite'
import type { SafeStorage } from 'electron'

export class SecretStore {
  readonly #db: DatabaseSync
  readonly #safeStorage: SafeStorage

  constructor(db: DatabaseSync, safeStorage: SafeStorage) {
    this.#db = db
    this.#safeStorage = safeStorage
    db.exec('CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, ciphertext BLOB NOT NULL) STRICT;')
  }

  async encrypt(value: string): Promise<Buffer> {
    // Electron 45's synchronous Linux backend lets us refuse the plaintext fallback.
    if (process.platform === 'linux') {
      this.#requireLinuxKeyring()
      return this.#safeStorage.encryptString(value)
    }
    if (!await this.#safeStorage.isAsyncEncryptionAvailable()) throw new Error('Secret storage unavailable')
    return this.#safeStorage.encryptStringAsync(value)
  }

  insert(id: string, ciphertext: Buffer): void {
    this.#db.prepare('INSERT INTO secrets (id, ciphertext) VALUES (?, ?)').run(id, ciphertext)
  }

  delete(id: string): void {
    this.#db.prepare('DELETE FROM secrets WHERE id = ?').run(id)
  }

  async read(id: string): Promise<string> {
    const row = this.#db.prepare('SELECT ciphertext FROM secrets WHERE id = ?').get(id)
    if (!row) throw new Error('Stored credential is missing')
    const ciphertext = Buffer.from(row.ciphertext as Uint8Array)

    if (process.platform === 'linux') {
      this.#requireLinuxKeyring()
      return this.#safeStorage.decryptString(ciphertext)
    }

    const { result, shouldReEncrypt } = await this.#safeStorage.decryptStringAsync(ciphertext)
    if (!result) throw new Error('Stored credential is unavailable')
    if (shouldReEncrypt) {
      const replacement = await this.encrypt(result)
      this.#db.prepare('UPDATE secrets SET ciphertext = ? WHERE id = ? AND ciphertext = ?')
        .run(replacement, id, ciphertext)
    }
    return result
  }

  #requireLinuxKeyring(): void {
    const backend = this.#safeStorage.getSelectedStorageBackend()
    if (backend === 'basic_text' || backend === 'unknown' || !this.#safeStorage.isEncryptionAvailable()) {
      throw new Error('System keyring unavailable')
    }
  }
}
