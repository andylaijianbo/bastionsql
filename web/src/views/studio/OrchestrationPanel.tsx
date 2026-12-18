import type { APIDefinitionPayload, ComponentRecord } from "../../api/client";
import { GuardrailPanel } from "./GuardrailPanel";
import { OboPanel } from "./OboPanel";

export interface OrchestrationPanelProps {
  draftDef: APIDefinitionPayload;
  components: ComponentRecord[];
  busy: boolean;
  activeId: string;
  onApplyComponent: (comp: ComponentRecord | undefined) => void;
  onDraftChange: (next: APIDefinitionPayload) => void;
  onPurgeCache: () => unknown;
}

export function OrchestrationPanel(props: OrchestrationPanelProps) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))] items-start gap-5">
      <OboPanel
        draftDef={props.draftDef}
        components={props.components}
        onApplyComponent={props.onApplyComponent}
        onDraftChange={props.onDraftChange}
      />
      <GuardrailPanel
        draftDef={props.draftDef}
        components={props.components}
        busy={props.busy}
        activeId={props.activeId}
        onApplyComponent={props.onApplyComponent}
        onDraftChange={props.onDraftChange}
        onPurgeCache={props.onPurgeCache}
      />
    </div>
  );
}
