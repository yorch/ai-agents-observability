import { Prisma } from '@ai-agents-observability/db';

/**
 * Everyone who worked on the PRs of a group. The query names their rollups `prr`. Also
 * people who do not share with the org, because the cost of a PR includes them.
 */
export const prPeopleSql = (where: Prisma.Sql = Prisma.sql`TRUE`) => Prisma.sql`(
  SELECT ARRAY_AGG(DISTINCT person)
  FROM jsonb_array_elements(
         COALESCE(jsonb_agg(prr.contributing_user_ids) FILTER (
           WHERE prr.contributing_user_ids IS NOT NULL AND ${where}
         ), '[]')
       ) AS pr (people),
       jsonb_array_elements_text(pr.people) AS p (person)
)`;
