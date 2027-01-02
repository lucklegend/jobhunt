import { defineConfig } from "vitest/config";

// On Windows, a working directory with a lower-case drive letter (c:\ rather
// than C:\) makes vitest load itself twice: the workers start from the c:\
// path while test imports resolve to C:\, so every test file fails with
// "Cannot read properties of undefined (reading 'config')". The path is fixed
// before this config loads, so all we can do is say so plainly.
const cwd = process.cwd();
if (/^[a-z]:/.test(cwd)) {
  const fixed = cwd.charAt(0).toUpperCase() + cwd.slice(1);
  throw new Error(
    `Run vitest from an upper-case drive path. In this terminal: cd "${fixed}"`,
  );
}

export default defineConfig({});
