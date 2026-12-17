import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, type ReleaseEnvironment } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import type { Workflow, WorkflowStep } from "../../api/workbench";
import QueryError from "../../components/QueryError";
import { btnSecondaryCls, inputCls, selectCls } from "../../components/ui";

function Mappings({label, values, onChange}: {label:string; values:Record<string,string>; onChange:(next:Record<string,string>)=>void}) {
  const { t } = useTranslation();
  const entries = Object.entries(values);
  const edit = (i:number, name:string, expr:string) => {
    if (entries.some(([k],j) => j !== i && k === name)) return;
    onChange(Object.fromEntries(entries.map((entry,j) => i === j ? [name,expr] : entry)));
  };
  return <fieldset className="space-y-2"><legend className="font-medium">{label}</legend>
    {entries.map(([name,expr],i) => <div className="flex flex-wrap gap-2" key={i}>
      <input aria-label={t("ops.fieldName")} className={inputCls + " flex-1"} value={name} onChange={e => edit(i,e.target.value,expr)} />
      <input aria-label={t("ops.expression")} className={inputCls + " flex-1 font-mono"} value={expr} onChange={e => edit(i,name,e.target.value)} />
      <button type="button" className={btnSecondaryCls} onClick={() => onChange(Object.fromEntries(entries.filter((_,j) => j !== i)))}>{t("ops.remove")}</button>
    </div>)}
    <button type="button" className={btnSecondaryCls} disabled={Object.hasOwn(values,"")} onClick={() => onChange({...values,"":""})}>{t("ops.addMapping")}</button>
  </fieldset>;
}

function conditionValue(text:string):unknown {
  try {return JSON.parse(text);} catch {return text;}
}

export default function WorkflowEditor({value, apiId, env, onChange}: {value:Workflow; apiId:string; env:ReleaseEnvironment; onChange:(value:Workflow)=>void}) {
  const { t } = useTranslation();
  const q = useQuery({queryKey:queryKeys.publishedAPIs(env), queryFn:() => api.listPublishedAPIs(env)});
  const options = (q.data?.items || []).filter(a => a.id !== apiId && a.contract.sideEffect === "read" && a.contract.api.kind !== "workflow");
  const change = (i:number, patch:Partial<WorkflowStep>) => onChange({...value,steps:value.steps.map((s,j) => j === i ? {...s,...patch} : s)});
  const add = () => {
    let n = value.steps.length + 1;
    while (value.steps.some(s => s.id === "step" + n)) n++;
    onChange({...value,steps:[...value.steps,{id:"step"+n, apiId:options[0]?.id || ""}]});
  };
  return <div className="space-y-3 text-xs">
    <QueryError queries={[q]} />
    <p>{t("ops.expressions")}</p>
    {value.steps.map((s,i) => <fieldset key={i} className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3">
      <legend>{t("ops.step",{count:i+1})}</legend>
      <div className="flex flex-wrap gap-2"><label>{t("ops.stepId")}<input className={inputCls} value={s.id} onChange={e => change(i,{id:e.target.value})} /></label>
        <label>{t("ops.childAPI")}<select className={selectCls} value={s.apiId} onChange={e => change(i,{apiId:e.target.value})}>
          {!options.some(a => a.id === s.apiId) && <option value={s.apiId}>{s.apiId || "—"}</option>}{options.map(a => <option key={a.id}>{a.id}</option>)}</select></label>
        <label>{t("ops.onError")}<select className={selectCls} value={s.onError || "stop"} onChange={e => change(i,{onError:e.target.value as "stop" | "continue"})}>
          <option value="stop">{t("ops.stop")}</option><option value="continue">{t("ops.continue")}</option></select></label>
      </div>
      <Mappings label={t("ops.inputMapping")} values={s.params || {}} onChange={params => change(i,{params})} />
      <label className="flex items-center gap-2"><input type="checkbox" checked={!!s.when} onChange={e => change(i,{when:e.target.checked ? {ref:"",equals:true} : undefined})} />{t("ops.condition")}</label>
      {s.when && <div className="flex flex-wrap gap-2">
        <label>{t("ops.expression")}<input className={inputCls} value={s.when.ref} onChange={e => change(i,{when:{ref:e.target.value,equals:s.when!.equals}})} /></label>
        <label>{t("ops.equals")}<input className={inputCls} defaultValue={JSON.stringify(s.when.equals)} onBlur={e => change(i,{when:{ref:s.when!.ref,equals:conditionValue(e.target.value)}})} /></label>
      </div>}
      <button type="button" className={btnSecondaryCls} disabled={value.steps.length === 1} onClick={() => onChange({...value,steps:value.steps.filter((_,j) => j !== i)})}>{t("ops.removeStep")}</button>
    </fieldset>)}
    <button type="button" className={btnSecondaryCls} disabled={value.steps.length >= 16 || !options.length} onClick={add}>{t("ops.addStep")}</button>
    <label className="block">{t("ops.rowsFrom")}<select className={selectCls} value={value.rowsFrom || ""} onChange={e => onChange({...value,rowsFrom:e.target.value})}>
      <option value="">{t("ops.singleRow")}</option>{value.steps.map((s,i) => <option key={i} value={s.id}>{s.id}</option>)}</select></label>
    <Mappings label={t("ops.output")} values={value.output} onChange={output => onChange({...value,output})} />
  </div>;
}
