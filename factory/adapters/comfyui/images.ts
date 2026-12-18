// What the worker reads out of a generated image itself: its type and size. The generator's word for them is never taken, and a file
// that is not an image the worker knows is refused rather than stored with guessed facts.

export interface ImageFacts {
	readonly mime: "image/png" | "image/jpeg";
	readonly extension: "png" | "jpg";
	readonly width: number;
	readonly height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// Start-of-frame markers of a JPEG: they carry the size (the others between C0 and CF are tables, not frames).
const JPEG_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** The size and type of a PNG or JPEG file, or null when the bytes are neither (or are cut off before the size). */
export function imageFacts(bytes: Uint8Array): ImageFacts | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.length >= 24 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
		// The first chunk of a PNG is IHDR: length(4) "IHDR"(4) width(4) height(4).
		if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return null;
		const width = view.getUint32(16);
		const height = view.getUint32(20);
		return width > 0 && height > 0 ? { mime: "image/png", extension: "png", width, height } : null;
	}
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let at = 2;
		while (at + 4 <= bytes.length) {
			if (bytes[at] !== 0xff) return null;
			const marker = bytes[at + 1]!;
			if (marker === 0xff) {
				at += 1;
				continue;
			}
			if (JPEG_FRAME.has(marker)) {
				if (at + 9 > bytes.length) return null;
				const height = view.getUint16(at + 5);
				const width = view.getUint16(at + 7);
				return width > 0 && height > 0 ? { mime: "image/jpeg", extension: "jpg", width, height } : null;
			}
			// A marker with no length (start of image, restart, end of image, a stand-alone TEM): the next marker follows at once.
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				at += 2;
				continue;
			}
			at += 2 + view.getUint16(at + 2);
		}
	}
	return null;
}
