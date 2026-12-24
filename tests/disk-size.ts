// What a mocked vault says a photo weighs on disk: as much as was last written.
export const diskSize = (createBinary: jest.Mock) => (): Promise<{ size: number }> =>
	Promise.resolve({ size: (createBinary.mock.calls.at(-1) as [string, ArrayBuffer] | undefined)?.[1].byteLength ?? 0 });
