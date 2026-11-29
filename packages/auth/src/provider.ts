export type ExternalIdentity = {
  display_name: string;
  email: string | null;
  external_id: string;
  provider_name: string;
  raw: Record<string, unknown>;
};

export type TeamMembership = {
  org: string;
  role: 'member' | 'maintainer';
  team_github_id: number;
  team_name: string;
  team_slug: string;
};

export interface IdentityProvider {
  completeAuthorize(params: {
    code: string;
    redirectUri: string;
    state: string;
  }): Promise<ExternalIdentity>;
  fetchTeams(identity: ExternalIdentity): Promise<TeamMembership[]>;
  /** True when the identity belongs to the GitHub org `org` (case-insensitive). Throws if it cannot be verified. */
  isOrgMember(identity: ExternalIdentity, org: string): Promise<boolean>;
  name: string;
  startAuthorize(redirect_uri: string): Promise<{ state: string; url: string }>;
}
