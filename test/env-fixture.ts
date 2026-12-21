export function withEnvironmentVariable<Result>(
	name: string,
	value: string,
	operation: () => Result,
): Result {
	const previous = process.env[name];
	try {
		process.env[name] = value;
		return operation();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}
