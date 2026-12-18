// The facts of a generated file are read from its bytes, and a file that is not a PNG or JPEG is not given invented ones.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { imageFacts } from "../adapters/comfyui/images.ts";
import { pngBytes } from "./fakes/comfyui.ts";

/** A JPEG skeleton: start of image, a table segment, then a baseline frame header of the given size. */
const jpegBytes = (width: number, height: number): Uint8Array => {
	const frame = Buffer.alloc(19);
	frame.writeUInt16BE(0xffc0, 0);
	frame.writeUInt16BE(17, 2);
	frame[4] = 8;
	frame.writeUInt16BE(height, 5);
	frame.writeUInt16BE(width, 7);
	return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), frame]);
};

describe("imageFacts", () => {
	it("reads a PNG and a JPEG", () => {
		assert.deepEqual(imageFacts(pngBytes(512, 768)), { mime: "image/png", extension: "png", width: 512, height: 768 });
		assert.deepEqual(imageFacts(jpegBytes(1024, 640)), { mime: "image/jpeg", extension: "jpg", width: 1024, height: 640 });
	});

	it("refuses what it cannot read: other types, cut-off files, a zero size", () => {
		assert.equal(imageFacts(Buffer.from("GIF89a....................")), null);
		assert.equal(imageFacts(pngBytes(512, 768).slice(0, 20)), null);
		assert.equal(imageFacts(pngBytes(0, 10)), null);
		assert.equal(imageFacts(jpegBytes(10, 10).slice(0, 12)), null);
		assert.equal(imageFacts(new Uint8Array()), null);
	});
});
