// The unit tests with the counters of counters.cjs in place of Jest's own coverage.
const base = require('../../jest.config.cjs');

module.exports = {
	...base,
	rootDir: '../..',
	setupFilesAfterEnv: ['<rootDir>/scripts/coverage/counters.cjs'],
	transform: { '/src/.+\\.ts$': '<rootDir>/scripts/coverage/counters.cjs', ...base.transform },
};
