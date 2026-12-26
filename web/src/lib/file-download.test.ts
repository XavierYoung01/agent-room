import { afterEach, expect, it, vi } from 'vitest'
import { downloadBase64File, downloadBlobFile } from './file-download'

const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
afterEach(() => {
    vi.restoreAllMocks()
    if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
    else Reflect.deleteProperty(URL, 'createObjectURL')
    if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
    else Reflect.deleteProperty(URL, 'revokeObjectURL')
})
function captureDownload() {
    const create = vi.fn((_blob: Blob) => 'blob:download-fixture'), revoke = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    return { create, revoke, click }
}
function encoded(blob: Blob): Promise<string> {
    return new Promise(resolve => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1])
        reader.readAsDataURL(blob)
    })
}
it('downloads the original retained Blob without re-encoding or changing its MIME', () => {
    const blob = new Blob(['\uFEFF# Snapshot\n全文\n'], { type: 'text/markdown' })
    const captured = captureDownload()
    downloadBlobFile('README.md', blob)
    expect(captured.create).toHaveBeenCalledExactlyOnceWith(blob)
    expect((captured.click.mock.instances[0] as HTMLAnchorElement).download).toBe('README.md')
    expect(captured.revoke).toHaveBeenCalledWith('blob:download-fixture')
})
it.each([['paper.pdf','%PDF-1.7','application/pdf'],['image.png','\x89PNG\r\n\x1a\n','image/png']])(
    'keeps every %s byte and MIME through base64 download', async (name, bytes, mime) => {
        const captured = captureDownload(), content = btoa(bytes)
        downloadBase64File(name, content, mime)
        const blob = captured.create.mock.calls[0][0] as Blob
        expect(blob.type).toBe(mime)
        expect(await encoded(blob)).toBe(content)
    })
