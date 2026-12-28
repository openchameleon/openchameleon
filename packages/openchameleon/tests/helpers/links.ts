import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function tryToLink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'openchameleon-link-'))
  try {
    symlinkSync(join(dir, 'nowhere'), join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Whether this process may make a symbolic link: on Windows that can need a privilege. */
export const canLink = tryToLink()
