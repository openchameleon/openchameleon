import type { Logger } from 'openchameleon'

/** The library's lines about a throwaway copy are noise to the person running the command. */
export const SILENT: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}
