import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  availableGroups,
  confirmJoin,
  enrollmentWindow,
  parseCategory,
  prepareJoin,
} from '../../src/brightspace/groups.js';
import { json, mockApi, signedInContext } from '../helpers.js';

afterEach(() => vi.restoreAllMocks());

const COURSE = '878187';
const CATEGORY = '70570';
const GROUP = '916769';
const ME = 9001;

const iso = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();

/** One capped group per category, the way TU Delft language courses publish their class groups. */
function category(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    GroupCategoryId: Number(CATEGORY),
    Name: 'Elementary 1G',
    Description: { Text: '', Html: '' },
    EnrollmentStyle: 5,
    MaxUsersPerGroup: 15,
    SelfEnrollmentStartDate: null,
    SelfEnrollmentExpiryDate: null,
    Groups: [Number(GROUP)],
    ...overrides,
  };
}

function group(enrollments: number[]): Record<string, unknown> {
  return {
    GroupId: Number(GROUP),
    Name: '- Tue+Fri 13.15-14.50 hrs',
    Code: 'g',
    Description: { Text: '', Html: '' },
    Enrollments: enrollments,
  };
}

/** Serves one category and its group; the enrolment POST adds the student to the group. */
function mockCourse(
  categoryData: Record<string, unknown>,
  members: number[],
): { calls: string[]; postedAt: number[] } {
  const postedAt: number[] = [];
  const enrolled = [...members];
  const calls = mockApi({
    [`/groups/${GROUP}/enrollments/`]: (_url: URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return undefined;
      postedAt.push(Date.now());
      enrolled.push((JSON.parse(String(init.body)) as { UserId: number }).UserId);
      return new Response('', { status: 200 });
    },
    [`/groupcategories/${CATEGORY}/groups/`]: () => json([group(enrolled)]),
    '/groupcategories/': () => json([categoryData]),
  });
  return { calls, postedAt };
}

describe('parseCategory', () => {
  it('treats D2L styles 3, 4 and 5 as self-enrollment and 1 and 2 as automatic', () => {
    const styles = [0, 1, 2, 3, 4, 5, 6].map((EnrollmentStyle) => {
      const parsed = parseCategory(category({ EnrollmentStyle }));
      return [parsed?.enrollmentStyle, parsed?.selfEnrollment];
    });
    expect(styles).toEqual([
      ['instructor', false],
      ['auto', false],
      ['auto', false],
      ['self_enrollment', true],
      ['self_enrollment', true],
      ['self_enrollment', true],
      ['single_user', false],
    ]);
  });
  it('reads the self-enrollment start and expiry dates', () => {
    const parsed = parseCategory(
      category({
        SelfEnrollmentStartDate: '2026-11-12T12:00:00.000Z',
        SelfEnrollmentExpiryDate: '2026-11-13T07:30:00.000Z',
      }),
    );
    expect(parsed).toMatchObject({
      selfEnrollmentStarts: '2026-11-12T12:00:00.000Z',
      selfEnrollmentExpires: '2026-11-13T07:30:00.000Z',
    });
  });
});

describe('enrollmentWindow', () => {
  const dates = {
    selfEnrollmentStarts: '2026-11-12T12:00:00.000Z',
    selfEnrollmentExpires: '2026-11-13T07:30:00.000Z',
  };
  it('follows the start and expiry dates', () => {
    expect(enrollmentWindow(dates, Date.parse('2026-11-12T11:59:59.999Z'))).toBe('not_started');
    expect(enrollmentWindow(dates, Date.parse('2026-11-12T12:00:00.000Z'))).toBe('open');
    expect(enrollmentWindow(dates, Date.parse('2026-11-13T07:30:00.000Z'))).toBe('closed');
  });
  it('is open when no dates are set', () => {
    expect(enrollmentWindow({ selfEnrollmentStarts: null, selfEnrollmentExpires: null })).toBe('open');
  });
});

describe('availableGroups', () => {
  it('lists a capped self-enrollment group that has not opened yet as not joinable', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ SelfEnrollmentStartDate: iso(3_600_000) }), [1, 2, 3]);
    const result = await availableGroups(ctx, COURSE);
    expect(result.categories).toHaveLength(1);
    expect(result.categories[0]).toMatchObject({ window: 'not_started', selfEnrollment: true });
    expect(result.categories[0]?.groups[0]).toMatchObject({ memberCount: 3, full: false, joinable: false });
  });
  it('leaves automatically filled categories out', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ EnrollmentStyle: 1 }), []);
    expect((await availableGroups(ctx, COURSE)).categories).toEqual([]);
  });
});

describe('prepareJoin', () => {
  it('refuses a preview that would expire before enrollment opens', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ SelfEnrollmentStartDate: iso(3_600_000) }), []);
    await expect(prepareJoin(ctx, COURSE, GROUP)).rejects.toMatchObject({
      code: 'NOT_ALLOWED',
      message: expect.stringContaining('opens on'),
    });
  });
  it('previews a join shortly before enrollment opens', async () => {
    const ctx = await signedInContext();
    const startsAt = iso(60_000);
    mockCourse(category({ SelfEnrollmentStartDate: startsAt }), []);
    const result = await prepareJoin(ctx, COURSE, GROUP);
    expect(result.preview).toMatchObject({ groupId: GROUP, categoryId: CATEGORY, opensAt: startsAt });
    expect(result.note).toContain('waits for the opening');
  });
  it('refuses once enrollment has closed', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ SelfEnrollmentExpiryDate: iso(-1_000) }), []);
    await expect(prepareJoin(ctx, COURSE, GROUP)).rejects.toMatchObject({
      code: 'NOT_ALLOWED',
      message: expect.stringContaining('closed on'),
    });
  });
  it('refuses a full group', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ MaxUsersPerGroup: 2 }), [1, 2]);
    await expect(prepareJoin(ctx, COURSE, GROUP)).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
  });
});

describe('confirmJoin', () => {
  it('joins an open group once and verifies the membership', async () => {
    const ctx = await signedInContext();
    const { calls, postedAt } = mockCourse(category(), [1]);
    const { confirmationToken } = await prepareJoin(ctx, COURSE, GROUP);
    const result = await confirmJoin(ctx, confirmationToken, true);
    expect(result).toMatchObject({ status: 'joined', group: { member: true, memberCount: 2 } });
    expect(postedAt).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith('POST'))).toEqual([
      `POST /d2l/api/lp/1.63/${COURSE}/groupcategories/${CATEGORY}/groups/${GROUP}/enrollments/`,
    ]);
    await expect(confirmJoin(ctx, confirmationToken, true)).rejects.toMatchObject({
      code: 'PREVIEW_EXPIRED',
    });
    expect(postedAt).toHaveLength(1);
  });
  it('waits for the opening when confirmed just before it', async () => {
    const ctx = await signedInContext();
    const startsAt = iso(400);
    const { postedAt } = mockCourse(category({ SelfEnrollmentStartDate: startsAt }), []);
    const { confirmationToken } = await prepareJoin(ctx, COURSE, GROUP);
    const result = await confirmJoin(ctx, confirmationToken, true);
    expect(result).toMatchObject({ status: 'joined' });
    expect(postedAt).toHaveLength(1);
    expect(postedAt[0]).toBeGreaterThanOrEqual(Date.parse(startsAt));
  });
  it('does not send anything when the student already is a member', async () => {
    const ctx = await signedInContext();
    const { postedAt } = mockCourse(category(), [1]);
    const { confirmationToken } = await prepareJoin(ctx, COURSE, GROUP);
    vi.restoreAllMocks();
    const after = mockCourse(category(), [1, ME]);
    await expect(confirmJoin(ctx, confirmationToken, true)).resolves.toMatchObject({
      status: 'already_member',
    });
    expect(postedAt).toHaveLength(0);
    expect(after.postedAt).toHaveLength(0);
  });
  it('does not send anything when the group filled up in the meantime', async () => {
    const ctx = await signedInContext();
    mockCourse(category({ MaxUsersPerGroup: 2 }), [1]);
    const { confirmationToken } = await prepareJoin(ctx, COURSE, GROUP);
    vi.restoreAllMocks();
    const after = mockCourse(category({ MaxUsersPerGroup: 2 }), [1, 2]);
    await expect(confirmJoin(ctx, confirmationToken, true)).rejects.toMatchObject({
      code: 'NOT_ALLOWED',
    });
    expect(after.postedAt).toHaveLength(0);
  });
});
