import { definePanelTabs } from "vinta-prototype-lab";
import { maestroTabs } from "vinta-ai-maestro-tab";

export default definePanelTabs([...maestroTabs(import.meta.env)]);
