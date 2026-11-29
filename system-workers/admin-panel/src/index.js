import SHELL from "../ui/index.html";
import CORE from "../ui/core.html";
import WORKERS from "../ui/workers.html";
import DATA from "../ui/data.html";
import PLATFORM from "../ui/platform.html";
import RESOURCES from "../ui/resources.html";
import { assemblePage, handlePanelRequest } from "./panel.js";

const PAGE = assemblePage(SHELL, [CORE, WORKERS, DATA, PLATFORM, RESOURCES]);

export default {
  /** @param {Request} request @param {import("./panel.js").PanelEnv} env */
  fetch(request, env) {
    return handlePanelRequest(request, env, PAGE);
  },
};
