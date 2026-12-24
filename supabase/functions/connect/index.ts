import { handle } from "../_shared/serve.ts";
import { connect } from "./connect.ts";

export default { fetch: handle(connect) };
