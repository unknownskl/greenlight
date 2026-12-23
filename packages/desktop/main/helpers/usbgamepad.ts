import { session } from 'electron'

const VENDOR_MICROSOFT = 0x045e

// Device class, subclass and protocol of Xbox One and Xbox Series controllers
const GIP_CLASS = 0xff
const GIP_SUBCLASS = 0x47
const GIP_PROTOCOL = 0xd0

/**
 * macOS only ships a driver for Microsoft's own Xbox controllers. Let the renderer talk to the
 * other ones over WebUSB, see renderer/lib/usbgamepad.ts. Other platforms have working drivers.
 */
export default function allowUsbGamepads() {
    if(process.platform !== 'darwin') {
        return
    }

    session.defaultSession.setDevicePermissionHandler((details) => {
        if(details.deviceType !== 'usb') {
            return false
        }

        const origin = new URL(details.origin)
        const isApp = origin.protocol === 'app:' || origin.hostname === 'localhost'
        const device = details.device as Electron.USBDevice

        return isApp &&
            device.vendorId !== VENDOR_MICROSOFT &&
            device.deviceClass === GIP_CLASS &&
            device.deviceSubclass === GIP_SUBCLASS &&
            device.deviceProtocol === GIP_PROTOCOL
    })
}
