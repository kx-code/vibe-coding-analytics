import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

for (const dir of ["bin", "src", "scripts", "test"]) {
  for (const file of readdirSync(dir)) {
    if (/\.[cm]?js$/.test(file)) execFileSync(process.execPath, ["--check", dir + "/" + file], { stdio: "inherit" });
  }
}
