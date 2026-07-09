import nextVitals from "eslint-config-next/core-web-vitals";

const generated = {
  ignores: [
    ".next/**",
    "node_modules/**",
    "tsconfig.tsbuildinfo",
  ],
};

const config = [
  generated,
  ...nextVitals,
];

export default config;
