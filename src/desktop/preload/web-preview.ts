import { contextBridge, ipcRenderer } from 'electron'
import { webPreviewChannels } from '../ipc-contracts.ts'

/**
 * Minimal, one-way reporting bridge for the sandboxed WebContentsView preview page.
 * NEVER exposes DesktopApi, window.ggbot, filesystem, shell, or any privileged invoke channels.
 * Main process ignores all messages unless sender matches the preview WebContentsView and
 * inspect mode is actively enabled, and strictly validates + clamps all payload fields.
 */
const guestBridge = Object.freeze({
  reportSelect(payload: unknown): void {
    ipcRenderer.send(webPreviewChannels.guestReportSelect, payload)
  },
  reportHover(payload: unknown): void {
    ipcRenderer.send(webPreviewChannels.guestReportHover, payload)
  },
  reportExit(): void {
    ipcRenderer.send(webPreviewChannels.guestReportExit)
  },
})

contextBridge.exposeInMainWorld('__ggbotPreviewBridge', guestBridge)
