import { defineConfig } from "deepsec/config";

export default defineConfig({
  projects: [
    { id: "atmospeak", root: ".." },
    // <deepsec:projects-insert-above>
  ],
});
