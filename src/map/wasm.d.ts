// A `.wasm` file imported with `with { type: "file" }` is the path of the file: on disk under `bun run`, inside the executable once compiled.
declare module "*.wasm" {
	const path: string;
	export default path;
}
