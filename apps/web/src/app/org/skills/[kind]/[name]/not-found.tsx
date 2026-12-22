import { NotFoundPanel } from '@/components/NotFoundPanel';

export default function OrgSkillNotFound() {
  return (
    <NotFoundPanel title="Skill not found" back={{ href: '/org/skills', label: 'Back to skills' }}>
      Nobody who shares activity with the org used a skill or command of this name in the period.
    </NotFoundPanel>
  );
}
