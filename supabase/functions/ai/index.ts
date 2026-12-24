import { handle } from "../_shared/serve.ts";
import { ai } from "./ai.ts";

export default { fetch: handle(ai) };
