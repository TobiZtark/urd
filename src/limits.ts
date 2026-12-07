/** Longer shell commands are not analysed: Urd asks about them instead. */
export const MAX_CHECKED_COMMAND = 32 * 1024;

/** How long one check may take before Urd stops it and asks instead. */
export const CHECK_TIME_LIMIT_MS = 2000;
