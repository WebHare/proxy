import { buildRelaxedConfig } from "@webhare/eslint-config";

export default [
  ...buildRelaxedConfig({ tsconfigRootDir: new URL("./src/", import.meta.url).pathname }),
];
