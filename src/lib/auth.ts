export const MIN_PASSWORD = 8;

export type PublicUser = {
	id: string;
	username: string;
	displayName: string;
	department: string;
};

export function normalizeUsername(value: string): string {
	return value.trim().toLowerCase();
}

export function normalizeDisplayName(value: string): string {
	return value.trim().replace(/\s+/g, " ");
}

export function validateUsername(username: string): string | null {
	if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
		return "Username must be 3–32 characters: letters, numbers, dots, underscores, or hyphens.";
	}
	return null;
}

export function validatePassword(password: string): string | null {
	if (password.length < MIN_PASSWORD) {
		return `Password must be at least ${MIN_PASSWORD} characters.`;
	}
	if (password.length > 128) return "Password is too long.";
	return null;
}
