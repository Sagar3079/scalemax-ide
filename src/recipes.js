/**
 * Ready-made starts for common requests, in the "/" menu: picking one puts its words in the message
 * box, to be finished and sent like any message ("/explain black holes" sends it at once). The web
 * chat has the same ones. A command of the same name (the user's, the project's) wins.
 */
export const RECIPES = Object.freeze([
  {
    name: 'debug',
    description: 'Find what causes an error, and the smallest safe fix',
    prompt: 'Debug the following error. Identify the root cause, propose the smallest safe fix, and give me a verification checklist.\n\nError or logs:\n',
  },
  {
    name: 'explain',
    description: 'Explain something clearly, in plain words',
    prompt: 'Explain the following clearly in plain language. Start with the outcome, then the key mechanism, one concrete example, and the main pitfall.\n\nTopic:\n',
  },
  {
    name: 'summarize',
    description: 'Sum up a document: decisions, risks, next steps',
    prompt: 'Summarise the attached or pasted material. Separate: executive summary, decisions, unresolved risks, owners, and next actions. Do not invent missing details.\n\nMaterial:\n',
  },
  {
    name: 'compare',
    description: 'Weigh options and recommend one',
    prompt: 'Compare the following options using explicit criteria. Show material trade-offs, risks, cost/effort, and finish with a recommendation for the stated goal.\n\nGoal and options:\n',
  },
  {
    name: 'api-test',
    description: 'Plan a small test for an API',
    prompt: 'Design a minimal API test for the following endpoint or behaviour. Include request, expected response, authentication assumptions, edge cases, and a safe verification command. Redact secrets.\n\nAPI behaviour:\n',
  },
].map((recipe) => Object.freeze({ ...recipe, argumentHint: '', source: 'recipe' })));

export function recipeFor(name) {
  const key = String(name || '').toLowerCase();
  return RECIPES.find((recipe) => recipe.name === key) || null;
}
