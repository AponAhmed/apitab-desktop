import { useState, type ReactNode } from 'react';
import { Textarea } from '@/components/ui/Textarea';
import { cn } from '@/utils/cn';
import type { RequestScripts } from '@/types';

type SubTab = keyof RequestScripts;

const SNIPPETS: Record<SubTab, { label: string; code: string }[]> = {
  preRequest: [
    { label: 'Set variable', code: 'apitab.environment.set("key", "value");' },
    { label: 'Collection variable', code: 'apitab.collectionVariables.set("key", "value");' },
    { label: 'Add header', code: 'apitab.request.headers.upsert({ key: "X-Request-Id", value: crypto.randomUUID() });' },
    {
      label: 'HMAC signature',
      code: 'const secret = apitab.variables.get("secret") ?? "";\nconst signature = CryptoJS.HmacSHA256(apitab.request.body.toString(), secret).toString();\napitab.request.headers.upsert({ key: "X-Signature", value: signature });',
    },
    {
      label: 'Fetch a token',
      code: 'const res = await apitab.sendRequest({\n  url: "{{base_url}}/login",\n  method: "POST",\n  header: { "Content-Type": "application/json" },\n  body: { mode: "raw", raw: JSON.stringify({ email: "", password: "" }) },\n});\napitab.collectionVariables.set("token", res.json().token);',
    },
    { label: 'Skip request', code: 'if (!apitab.variables.get("token")) {\n  apitab.execution.skipRequest();\n}' },
  ],
  postResponse: [
    {
      label: 'Status is 200',
      code: 'apitab.test("Status is 200", () => {\n  apitab.response.to.have.status(200);\n});',
    },
    {
      label: 'Save token',
      code: 'const data = apitab.response.json();\napitab.environment.set("token", data.token);',
    },
    {
      label: 'Has property',
      code: 'apitab.test("Body has id", () => {\n  apitab.expect(apitab.response.json()).to.have.property("id");\n});',
    },
    {
      label: 'Response time',
      code: 'apitab.test("Under 500ms", () => {\n  apitab.expect(apitab.response.responseTime).to.be.below(500);\n});',
    },
    {
      label: 'JSON schema',
      code: 'apitab.test("Matches schema", () => {\n  apitab.response.to.have.jsonSchema({\n    type: "object",\n    required: ["id"],\n    properties: { id: { type: "number" } },\n  });\n});',
    },
    { label: 'Next request', code: '// Collection Runner only. Pass null to stop.\napitab.execution.setNextRequest("Request name");' },
  ],
};

const PLACEHOLDER: SubTabText = {
  preRequest: '// Runs before the request is sent.\n// Use apitab.environment.set(...) to prepare variables.',
  postResponse: '// Runs after the response arrives.\n// Use apitab.test(...) and apitab.expect(...) to write tests.',
};
type SubTabText = Record<SubTab, string>;

interface ScriptEditorProps {
  scripts: RequestScripts;
  onChange: (tab: SubTab, code: string) => void;
  /** Shown above the editor for the selected tab. */
  notice?: (tab: SubTab) => ReactNode;
  className?: string;
}

/** Pre-request / post-response editor, shared by requests, folders and collections. */
export function ScriptEditor({ scripts, onChange, notice, className }: ScriptEditorProps) {
  const [sub, setSub] = useState<SubTab>('preRequest');
  const value = scripts[sub];

  const insert = (code: string) => {
    onChange(sub, value.trim() === '' ? code : `${value.replace(/\s+$/, '')}\n\n${code}`);
  };

  const items: { id: SubTab; label: string }[] = [
    { id: 'preRequest', label: 'Pre-request' },
    { id: 'postResponse', label: 'Post-response' },
  ];

  return (
    <div className={cn('flex', className ?? 'h-full')}>
      <div className="w-36 shrink-0 space-y-0.5 border-r border-slate-200 p-1.5 dark:border-slate-800">
        {items.map((it) => (
          <button
            key={it.id}
            type="button"
            onClick={() => setSub(it.id)}
            className={cn(
              'flex w-full items-center justify-between gap-1 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors',
              sub === it.id
                ? 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100'
                : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200',
            )}
          >
            <span className="truncate">{it.label}</span>
            {scripts[it.id].trim() !== '' && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" />}
          </button>
        ))}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-2 p-2.5">
        {notice?.(sub)}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-400">Insert:</span>
          {SNIPPETS[sub].map((s) => (
            <button
              key={s.label}
              type="button"
              onClick={() => insert(s.code)}
              className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              {s.label}
            </button>
          ))}
        </div>
        <Textarea
          value={value}
          onChange={(e) => onChange(sub, e.target.value)}
          placeholder={PLACEHOLDER[sub]}
          aria-label={sub === 'preRequest' ? 'Pre-request script' : 'Post-response script'}
          className="min-h-[180px] flex-1"
        />
        <p className="text-[11px] text-slate-400">
          JavaScript, with <code className="font-mono">await</code> and{' '}
          <code className="font-mono">require(&quot;lodash&quot;)</code>-style libraries. Postman scripts run as they
          are: <code className="font-mono">pm</code> and <code className="font-mono">apitab</code> are the same object.
        </p>
      </div>
    </div>
  );
}
