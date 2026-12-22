import { requestGrant } from '@/app/admin/access-grants/actions';
import {
  ActionForm,
  Button,
  ButtonLink,
  Field,
  Input,
  PageHeader,
  Select,
  Textarea,
} from '@/components/ui';
import { requireGrantRequester } from '@/lib/roles';

export const metadata = { title: 'Request access · My agents' };

export const dynamic = 'force-dynamic';

export default async function RequestGrantPage() {
  await requireGrantRequester();

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <PageHeader
        breadcrumb="Access grants"
        title="Request access grant"
        description="Request time-boxed access to another person's sessions and transcripts. The request grants nothing until an organization admin approves it with an expiry. Every step is audited and visible to the viewed user."
      />

      <ActionForm action={requestGrant} className="space-y-4" resetOnSuccess>
        <Field label="Scope" htmlFor="scope">
          <Select id="scope" name="scope" defaultValue="SINGLE_SESSION">
            <option value="SINGLE_SESSION">A single session</option>
            <option value="USER_SESSIONS">All sessions of one person</option>
          </Select>
        </Field>

        <Field
          label="Session link or ID (for a single session)"
          htmlFor="targetSession"
          hint="Paste the address of a session page, or its ID."
        >
          <Input id="targetSession" name="targetSession" className="font-mono" />
        </Field>

        <Field
          label="Email or GitHub login (for all sessions of one person)"
          htmlFor="targetUser"
          hint="A user ID also works. For privacy, this form does not tell you whether an account or session exists. Check the spelling: an admin closes requests that match nobody."
        >
          <Input
            id="targetUser"
            name="targetUser"
            placeholder="colleague@example.com or octocat"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono"
          />
        </Field>

        <Field label="Justification (required)" htmlFor="justification">
          <Textarea
            id="justification"
            name="justification"
            required
            rows={3}
            placeholder="Why is this access needed?"
          />
        </Field>

        <div className="flex gap-2">
          <Button type="submit">Submit request</Button>
          <ButtonLink variant="secondary" href="/me/grants">
            See my requests
          </ButtonLink>
        </div>
      </ActionForm>
    </div>
  );
}
