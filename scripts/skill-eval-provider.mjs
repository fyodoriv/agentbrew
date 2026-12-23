// promptfoo provider for scripts/skill-eval.mjs: one isolated `claude -p` answer.
import { answer } from "./skill-eval.mjs";

export default class SkillEvalProvider {
  constructor(options) {
    this.config = options.config;
    this.label = options.label;
  }

  id() {
    return `skill-eval:${this.config.arm}`;
  }

  async callApi(prompt, context) {
    try {
      return answer({ ...this.config, skillDir: context.vars.skill_dir, prompt });
    } catch (error) {
      return { error: error.message };
    }
  }
}
