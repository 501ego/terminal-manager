/** What the prompt of the app knows of its shell: the environments started in it and the versions it would run. */
export interface PromptInfo {
  /** Path of the Python environment in use. */
  venv: string;
  conda: string;
  python: string;
  node: string;
  user: string;
}

const MAX_FIELD = 200;

/** Reads the report `E|venv|conda|python|node|user@host` of `prompt.bash`; null for another text. */
export function promptInfo(data: string): PromptInfo | null {
  const [kind, ...fields] = data.split("|");
  if (kind !== "E" || fields.length !== 5 || fields.some((field) => field.length > MAX_FIELD)) return null;
  const [venv, conda, python, node, user] = fields;
  return { venv, conda, python, node: node.replace(/^v/, ""), user };
}

/** Whether git takes `name` for a new branch, among the names that need no quotes. */
export function isBranchName(name: string): boolean {
  return /^[\w][\w./-]*$/.test(name) && !/\.\.|\/\/|\/\.|[./]$|\.lock(\/|$)/.test(name);
}
