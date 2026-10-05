// Rasterize the vector mark without maintaining separate icon drawings.
import { chromium } from 'playwright'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const publicDir = new URL('../public/', import.meta.url)
const svg = await readFile(new URL('icon.svg', publicDir), 'utf8')
const browser = await chromium.launch({ headless: true })
try {
    const page = await browser.newPage()
    async function raster(size, maskable = false) {
        return Buffer.from(await page.evaluate(async ({ svg, size }) => {
            const image = new Image()
            image.src = `data:image/svg+xml;base64,${btoa(svg)}`
            await image.decode()
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = size
            canvas.getContext('2d').drawImage(image, 0, 0, size, size)
            return canvas.toDataURL('image/png').split(',')[1]
        }, { svg: maskable ? svg.replace('rx="112"', 'rx="0"') : svg, size }), 'base64')
    }
    for (const size of [64, 192, 512]) {
        await writeFile(new URL(`pwa-${size}x${size}.png`, publicDir), await raster(size))
    }
    for (const size of [192, 512]) {
        await writeFile(new URL(`pwa-maskable-${size}x${size}.png`, publicDir), await raster(size, true))
    }
    await writeFile(new URL('apple-touch-icon-180x180.png', publicDir), await raster(180))
    // ICO supports PNG frames; retain crisp tab icons at each native size.
    const sizes = [16, 32, 48]
    const images = await Promise.all(sizes.map(size => raster(size)))
    const header = Buffer.alloc(6 + sizes.length * 16)
    header.writeUInt16LE(1, 2)
    header.writeUInt16LE(sizes.length, 4)
    let offset = header.length
    for (const [index, size] of sizes.entries()) {
        const entry = 6 + index * 16
        header[entry] = header[entry + 1] = size
        header.writeUInt16LE(1, entry + 4)
        header.writeUInt16LE(32, entry + 6)
        header.writeUInt32LE(images[index].length, entry + 8)
        header.writeUInt32LE(offset, entry + 12)
        offset += images[index].length
    }
    await writeFile(new URL('favicon.ico', publicDir), Buffer.concat([header, ...images]))
    console.log(`Generated 6 PNG icons and 3-frame favicon from ${fileURLToPath(new URL('icon.svg', publicDir))}`)
} finally {
    await browser.close()
}
