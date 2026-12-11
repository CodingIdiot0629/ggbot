import { contextBridge, ipcRenderer } from 'electron'
import { webPreviewChannels, type WebPreviewPopOutApi } from '../ipc-contracts.ts'

const popOutApi: WebPreviewPopOutApi = {
  getState: () => ipcRenderer.invoke(webPreviewChannels.getState),
  navigate: (rawUrl) => ipcRenderer.invoke(webPreviewChannels.navigate, rawUrl),
  goBack: () => ipcRenderer.invoke(webPreviewChannels.goBack),
  goForward: () => ipcRenderer.invoke(webPreviewChannels.goForward),
  reload: () => ipcRenderer.invoke(webPreviewChannels.reload),
  setBounds: (bounds) => ipcRenderer.invoke(webPreviewChannels.setBounds, bounds),
  setVisible: (visible) => ipcRenderer.invoke(webPreviewChannels.setVisible, visible),
  setInspecting: (enabled) => ipcRenderer.invoke(webPreviewChannels.setInspecting, enabled),
  dockBack: () => ipcRenderer.invoke(webPreviewChannels.setPopOut, false),
  submitAnnotation: (payload) => ipcRenderer.invoke(webPreviewChannels.submitPopOutAnnotation, payload),
  onState: (listener) =>
    ipcRenderer.on(webPreviewChannels.stateChanged, (_event, state) => listener(state)),
  onElementSelected: (listener) =>
    ipcRenderer.on(webPreviewChannels.elementSelected, (_event, selection) => listener(selection)),
  onAnnotationCount: (listener) =>
    ipcRenderer.on(webPreviewChannels.annotationCountChanged, (_event, count) => listener(count)),
}

contextBridge.exposeInMainWorld('ggbotWebPreviewPopOut', popOutApi)
