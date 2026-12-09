import fs from 'fs'
import path from 'path'
import { Pairing } from './client'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An S2 Connect node ID is a UUID, and so must be the resource ID of an RM that pairs. */
export function nodeIdProblem (resourceId: unknown): string | undefined {
  return typeof resourceId === 'string' && UUID.test(resourceId) ? undefined : `S2 Connect needs a UUID as resource ID, not "${resourceId}"`
}

/**
 * Keeps each RM's pairing in a file of its own. S2 Connect replaces the access token on every
 * session, and Node-RED changes credentials only on a deploy, so they can't hold it.
 */
export class PairingStore {
  constructor (private readonly dir: string) {}

  private file (resourceId: string): string {
    // Also keeps the path inside dir.
    const problem = nodeIdProblem(resourceId)
    if (problem) throw new Error(problem)
    return path.join(this.dir, `s2-connect-${resourceId}.json`)
  }

  load (resourceId: string): Pairing | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file(resourceId), 'utf8')) as Pairing
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
  }

  save (resourceId: string, pairing: Pairing): void {
    const file = this.file(resourceId)
    fs.mkdirSync(this.dir, { recursive: true })
    // Written whole and synced, then renamed: a torn or lost file, e.g. after a power cut, would
    // lose the only access token the CEM accepts.
    // Removed first: open() keeps the mode of an existing file.
    fs.rmSync(`${file}.tmp`, { force: true })
    const fd = fs.openSync(`${file}.tmp`, 'w', 0o600)
    try {
      // writeSync may write only part of it, e.g. at a disk-space limit; writeFileSync writes it all or throws
      fs.writeFileSync(fd, JSON.stringify(pairing, null, 2))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(`${file}.tmp`, file)
    // The rename is only safe once the directory is on disk too. Windows can't open a directory.
    if (process.platform !== 'win32') {
      const dir = fs.openSync(this.dir, 'r')
      try {
        fs.fsyncSync(dir)
      } finally {
        fs.closeSync(dir)
      }
    }
  }

  remove (resourceId: string): void {
    fs.rmSync(this.file(resourceId), { force: true })
  }
}
