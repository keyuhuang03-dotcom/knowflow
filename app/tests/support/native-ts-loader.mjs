import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function isFile(pathname) {
  return existsSync(pathname) && statSync(pathname).isFile();
}

export async function resolve(specifier, context, nextResolve) {
  const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
  const isAlias = specifier.startsWith("@/");
  if ((isRelative || isAlias) && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    const base = isAlias
      ? path.join(appRoot, "src", specifier.slice(2))
      : path.resolve(path.dirname(parentPath), specifier);
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mjs`,
      `${base}.js`,
      path.join(base, "index.ts"),
      path.join(base, "index.mjs"),
    ];
    for (const candidate of candidates) {
      if (isFile(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
  }
  if (specifier.startsWith("next/") && !path.extname(specifier)) {
    const base = path.join(appRoot, "node_modules", specifier);
    for (const candidate of [`${base}.js`, path.join(base, "index.js")]) {
      if (isFile(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
