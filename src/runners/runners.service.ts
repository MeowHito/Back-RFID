import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Runner, RunnerDocument } from './runner.schema';
import { RunnerEditLog, RunnerEditLogDocument } from './runner-edit-log.schema';
import { CreateRunnerDto } from './dto/create-runner.dto';
import { Event, EventDocument } from '../events/event.schema';
import { TimingRecord, TimingRecordDocument } from '../timing/timing-record.schema';
import { Campaign, CampaignDocument } from '../campaigns/campaign.schema';
import { isThaiNationality } from '../common/nationality.util';

// Bio fields an admin can hand-edit via PUT /runners/:id that a RaceTiger re-import would otherwise clobber
export const PROTECTED_BIO_FIELDS = [
    'firstName', 'lastName', 'firstNameTh', 'lastNameTh', 'gender', 'category',
    'ageGroup', 'age', 'nationality', 'birthDate', 'idNo', 'team', 'teamName',
    'chipCode', 'rfidTag', 'printingCode', 'email', 'phone',
    // Personal details — also admin-owned once hand-edited
    'box', 'shirtSize', 'province', 'address', 'bloodType', 'chronicDiseases',
    'medicalInfo', 'emergencyContact', 'emergencyPhone',
];

// Race-status / result fields. Not part of manuallyEditedFields (sync owns them via its own
// isManualStatus rules), but every admin change to them is written to the audit log.
export const LOGGED_STATUS_FIELDS = [
    'status', 'statusNote', 'statusCheckpoint',
    'netTime', 'gunTime', 'elapsedTime', 'finishTime', 'startTime',
    'returnedHome', 'returnedHomeNote',
];

/** Every field whose manual change produces a RunnerEditLog entry. */
export const LOGGED_FIELDS = [...PROTECTED_BIO_FIELDS, ...LOGGED_STATUS_FIELDS];

/** Non-string fields need coercing back from their logged string form on restore. */
const FIELD_VALUE_TYPES: Record<string, 'number' | 'date' | 'boolean'> = {
    age: 'number',
    netTime: 'number',
    gunTime: 'number',
    elapsedTime: 'number',
    birthDate: 'date',
    finishTime: 'date',
    startTime: 'date',
    returnedHome: 'boolean',
};

/**
 * Canonical string form of a field value — used for logging AND drift comparison.
 *
 * Must be field-aware: the edit form submits a birth date as '2005-01-12' while Mongoose
 * stores it as a Date ('2005-01-12T00:00:00.000Z'), and a time as '1234' vs the stored 1234.
 * Comparing the raw forms would report a drift that isn't there, so date/number fields are
 * normalised to one canonical representation on both sides.
 */
export function toLoggableValue(v: unknown, field?: string): string {
    const type = field ? FIELD_VALUE_TYPES[field] : undefined;
    // Booleans normalise before the empty check: an unset flag and an explicit `false`
    // are the same state, so they must produce the same string or every save logs a
    // change that never happened.
    if (type === 'boolean') return String(v === true || v === 'true');
    if (v === null || v === undefined || v === '') return '';

    if (type === 'date' || v instanceof Date) {
        const d = v instanceof Date ? v : new Date(v as string | number);
        if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    if (type === 'number') {
        const n = Number(v);
        if (Number.isFinite(n)) return String(n);
    }

    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    // Arrays/objects only reach here for unexpected payloads — keep them readable, never '[object Object]'.
    try {
        return JSON.stringify(v) ?? '';
    } catch {
        return '';
    }
}

/** Turn a logged string back into the value type the Runner schema expects. */
function coerceLoggedValue(field: string, raw: string): unknown {
    const type = FIELD_VALUE_TYPES[field];
    if (!type) return raw ?? '';
    if (type === 'boolean') return raw === 'true';
    if (raw === '' || raw === undefined || raw === null) return type === 'number' ? 0 : null;
    if (type === 'number') {
        const n = Number(raw);
        return Number.isFinite(n) ? n : 0;
    }
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
}

export interface RunnerFilter {
    eventId?: string;
    campaignId?: string;
    category?: string;
    gender?: string;
    ageGroup?: string;
    box?: string;
    status?: string;
    search?: string;
    checkpoint?: string;
    chipStatus?: string;
    runnerStatus?: string; // comma-separated: no_bib,dup_bib,no_chip,dup_chip,ready,no_name,no_gender,no_nat,no_age,no_wave
    nationality?: string; // 'thai' | 'foreign' — filter by nationality group
    sortBy?: string; // bib, firstName, ageGroup, chipCode
    sortOrder?: string; // asc, desc
}

/** Case-insensitive match for Thailand nationality tokens (mirrors isThaiNationality). */
const THAI_NATIONALITY_REGEX = /^\s*(tha|th|thai|thailand|ไทย)\s*$/i;

/** Mongo condition for a nationality group ('thai' includes empty/unknown, per app convention). */
function nationalityGroupCondition(kind?: string): Record<string, any> | null {
    if (kind === 'thai') {
        return { $or: [{ nationality: { $exists: false } }, { nationality: { $in: ['', null] } }, { nationality: THAI_NATIONALITY_REGEX }] };
    }
    if (kind === 'foreign') {
        return { nationality: { $exists: true, $nin: ['', null], $not: THAI_NATIONALITY_REGEX } };
    }
    return null;
}

export interface PagingData {
    page: number;
    limit: number;
    search?: string;
}

@Injectable()
export class RunnersService {
    constructor(
        @InjectModel(Runner.name) private runnerModel: Model<RunnerDocument>,
        @InjectModel(Event.name) private eventModel: Model<EventDocument>,
        @InjectModel(TimingRecord.name) private timingModel: Model<TimingRecordDocument>,
        @InjectModel(Campaign.name) private campaignModel: Model<CampaignDocument>,
        @InjectModel(RunnerEditLog.name) private runnerEditLogModel: Model<RunnerEditLogDocument>,
    ) { }

    // Get all runners without filter (for debugging/checking data)
    async findAll(limit: number = 100): Promise<RunnerDocument[]> {
        return this.runnerModel.find().limit(limit).sort({ createdAt: -1 }).lean().exec() as Promise<RunnerDocument[]>;
    }

    async create(createRunnerDto: CreateRunnerDto): Promise<RunnerDocument> {
        const runner = new this.runnerModel({
            ...createRunnerDto,
            eventId: new Types.ObjectId(createRunnerDto.eventId),
        });
        return runner.save();
    }

    async createMany(runners: CreateRunnerDto[], updateExisting = false): Promise<{ inserted: number; updated: number; errors: string[] }> {
        const result = { inserted: 0, updated: 0, errors: [] as string[] };
        if (!runners || runners.length === 0) return result;

        if (updateExisting) {
            // Use bulkWrite with upsert — update bio fields, but NEVER overwrite status/timing
            const bulkOps = runners.map(r => {
                const bioFields: Record<string, any> = {
                    firstName: r.firstName,
                    lastName: r.lastName,
                    gender: r.gender,
                    category: r.category,
                    eventId: new Types.ObjectId(r.eventId),
                };
                // Only set optional bio fields if they have a value
                if (r.firstNameTh) bioFields.firstNameTh = r.firstNameTh;
                if (r.lastNameTh) bioFields.lastNameTh = r.lastNameTh;
                if (r.age) bioFields.age = r.age;
                if (r.ageGroup) bioFields.ageGroup = r.ageGroup;
                if (r.team) bioFields.team = r.team;
                if (r.teamName) bioFields.teamName = r.teamName;
                if (r.box) bioFields.box = r.box;
                if (r.chipCode) bioFields.chipCode = r.chipCode;
                if (r.rfidTag) bioFields.rfidTag = r.rfidTag;
                if (r.nationality) bioFields.nationality = r.nationality;
                if (r.province) bioFields.province = r.province;
                if (r.address) bioFields.address = r.address;
                if (r.phone) bioFields.phone = r.phone;
                if (r.birthDate) bioFields.birthDate = r.birthDate;
                if (r.idNo) bioFields.idNo = r.idNo;
                if (r.email) bioFields.email = r.email;
                if ((r as any).athleteId) bioFields.athleteId = (r as any).athleteId;
                if (r.raceTigerBio && Object.keys(r.raceTigerBio).length) bioFields.raceTigerBio = { $literal: r.raceTigerBio };
                if (r.sourceFile) bioFields.sourceFile = r.sourceFile;

                // Pipeline update: skip any field an admin has manually edited (tracked in
                // manuallyEditedFields), and only apply insert-only defaults when the field
                // doesn't already exist (equivalent to $setOnInsert, which pipeline updates don't support).
                const setStage: Record<string, any> = {};
                for (const [key, value] of Object.entries(bioFields)) {
                    setStage[key] = PROTECTED_BIO_FIELDS.includes(key)
                        ? { $cond: [{ $in: [key, { $ifNull: ['$manuallyEditedFields', []] }] }, `$${key}`, value] }
                        : value;
                }
                const insertOnlyDefaults: Record<string, any> = {
                    status: 'not_started',
                    isStarted: false,
                    isManualStatus: false,
                    netTime: 0,
                    elapsedTime: 0,
                    overallRank: 0,
                    genderRank: 0,
                    ageGroupRank: 0,
                    categoryRank: 0,
                };
                for (const [key, value] of Object.entries(insertOnlyDefaults)) {
                    setStage[key] = { $ifNull: [`$${key}`, value] };
                }

                return {
                    updateOne: {
                        filter: { eventId: new Types.ObjectId(r.eventId), bib: r.bib },
                        update: [{ $set: setStage }],
                        upsert: true,
                    },
                };
            });
            const bulkResult = await this.runnerModel.bulkWrite(bulkOps as any, { ordered: false });
            result.inserted = bulkResult.upsertedCount || 0;
            result.updated = bulkResult.modifiedCount || 0;
        } else {
            // Insert only, skip duplicates (ordered: false continues past errors)
            try {
                const docs = runners.map(r => ({
                    ...r,
                    eventId: new Types.ObjectId(r.eventId),
                }));
                const inserted = await this.runnerModel.insertMany(docs, { ordered: false });
                result.inserted = inserted.length;
            } catch (err: any) {
                // MongoDB duplicate key errors (code 11000) — partial success
                if (err.code === 11000 || err.writeErrors) {
                    const successCount = err.insertedDocs?.length ?? err.result?.nInserted ?? 0;
                    result.inserted = successCount;
                    const dupCount = runners.length - successCount;
                    if (dupCount > 0) {
                        result.errors.push(`${dupCount} BIB ซ้ำ (duplicate) — ข้ามไป`);
                    }
                } else {
                    throw err;
                }
            }
        }
        return result;
    }

    /** Count runners by event (fast, uses index) – use this instead of findByEvent().length */
    async countByEvent(eventId: string): Promise<number> {
        return this.runnerModel.countDocuments({
            eventId: new Types.ObjectId(eventId),
        }).exec();
    }

    /** Count runners grouped by category for a campaign — single aggregation instead of N requests */
    async countByEventGrouped(campaignId: string): Promise<Record<string, number>> {
        const campaignOid = new Types.ObjectId(campaignId);
        const events = await (this.runnerModel.db.model('Event') as any)
            .find({ $or: [{ campaignId: campaignOid }, { campaignId: campaignId }] })
            .select('_id').lean().exec();
        const eventIds = events.map((e: any) => new Types.ObjectId(String(e._id)));
        eventIds.push(campaignOid);

        const results = await this.runnerModel.aggregate([
            { $match: { eventId: { $in: eventIds } } },
            { $group: { _id: '$category', count: { $sum: 1 } } },
        ]).exec();

        const counts: Record<string, number> = {};
        let total = 0;
        for (const r of results) {
            counts[r._id] = r.count;
            total += r.count;
        }
        counts['__all__'] = total;
        return counts;
    }

    /**
     * Distinct ageGroup labels actually in use, grouped by category.
     *
     * RaceTiger labels the same real bracket differently per distance ("30 - 39"
     * on 25K vs "30-39" on 15K), so the participants edit form has to offer the
     * labels that the *target* distance uses — otherwise moving a runner between
     * distances leaves them alone in a one-off bucket.
     */
    async getAgeGroupsByCategory(campaignId: string): Promise<Record<string, { label: string; count: number }[]>> {
        const campaignOid = new Types.ObjectId(campaignId);
        const events = await (this.runnerModel.db.model('Event') as any)
            .find({ $or: [{ campaignId: campaignOid }, { campaignId: campaignId }] })
            .select('_id').lean().exec();
        const eventIds = events.map((e: any) => new Types.ObjectId(String(e._id)));
        eventIds.push(campaignOid);

        const results = await this.runnerModel.aggregate([
            { $match: { eventId: { $in: eventIds }, ageGroup: { $nin: [null, ''] } } },
            { $group: { _id: { category: '$category', ageGroup: '$ageGroup' }, count: { $sum: 1 } } },
            { $sort: { count: -1 } },
        ]).exec();

        const byCategory: Record<string, { label: string; count: number }[]> = {};
        for (const r of results) {
            const cat = r._id?.category || '';
            const label = r._id?.ageGroup || '';
            if (!cat || !label) continue;
            (byCategory[cat] ||= []).push({ label, count: r.count });
        }
        return byCategory;
    }

    /** List runners by event. Callers expect the full list (shared links, update-event moves),
     *  so the cap is a runaway guard only — a 2000 cap silently dropped runners in big distances. */
    async findByEvent(filter: RunnerFilter, limitCap: number = 100000): Promise<RunnerDocument[]> {
        const query: any = { eventId: new Types.ObjectId(filter.eventId) };

        if (filter.category) query.category = filter.category;
        if (filter.gender) query.gender = filter.gender;
        if (filter.ageGroup) query.ageGroup = filter.ageGroup;
        if (filter.box) query.box = filter.box;
        if (filter.status) query.status = filter.status;
        if (filter.checkpoint) query.latestCheckpoint = filter.checkpoint;

        if (filter.search) {
            query.$or = [
                { bib: { $regex: filter.search, $options: 'i' } },
                { firstName: { $regex: filter.search, $options: 'i' } },
                { lastName: { $regex: filter.search, $options: 'i' } },
                { firstNameTh: { $regex: filter.search, $options: 'i' } },
                { lastNameTh: { $regex: filter.search, $options: 'i' } },
            ];
        }

        return this.runnerModel
            .find(query)
            .sort({ overallRank: 1, bib: 1 })
            .limit(limitCap)
            .lean()
            .exec() as Promise<RunnerDocument[]>;
    }

    async findByEventIds(
        eventIds: string[],
        filter?: Pick<RunnerFilter, 'category' | 'gender' | 'ageGroup' | 'status' | 'checkpoint' | 'search'>,
        // Callers treat this as "every runner in the campaign" (/event, /admin/results,
        // rank maps) — a low cap silently drops the tail (SAUCONY BKK10K: 5663 → 5000).
        limitCap: number = 100000,
    ): Promise<RunnerDocument[]> {
        const objectIds = eventIds
            .filter((id): id is string => Boolean(id) && Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id));

        if (!objectIds.length) {
            return [];
        }

        const query: any = { eventId: { $in: objectIds } };
        if (filter?.category) query.category = filter.category;
        if (filter?.gender) query.gender = filter.gender;
        if (filter?.ageGroup) query.ageGroup = filter.ageGroup;
        if (filter?.status) query.status = filter.status;
        if (filter?.checkpoint) query.latestCheckpoint = filter.checkpoint;

        if (filter?.search) {
            query.$or = [
                { bib: { $regex: filter.search, $options: 'i' } },
                { firstName: { $regex: filter.search, $options: 'i' } },
                { lastName: { $regex: filter.search, $options: 'i' } },
                { firstNameTh: { $regex: filter.search, $options: 'i' } },
                { lastNameTh: { $regex: filter.search, $options: 'i' } },
            ];
        }

        return this.runnerModel
            .find(query)
            .sort({ overallRank: 1, bib: 1 })
            .limit(limitCap)
            .lean()
            .exec() as Promise<RunnerDocument[]>;
    }

    async findByEventWithPaging(filter: RunnerFilter, paging?: PagingData, skipStatusCounts = false): Promise<{ data: RunnerDocument[]; total: number; dupBibs?: string[]; dupChips?: string[]; statusCounts?: Record<string, number> }> {
        const t0 = Date.now();

        // --- 1. Resolve event IDs (1 DB call) ---
        let eventOidFilter: any;
        if (filter.campaignId && Types.ObjectId.isValid(filter.campaignId)) {
            const campaignOid = new Types.ObjectId(filter.campaignId);
            const events = await (this.runnerModel.db.model('Event') as any)
                .find({ $or: [{ campaignId: campaignOid }, { campaignId: filter.campaignId }] })
                .select('_id').lean().exec();
            const eventIds = events.map((e: any) => new Types.ObjectId(String(e._id)));
            eventIds.push(campaignOid);
            eventOidFilter = { $in: eventIds };
        } else {
            eventOidFilter = new Types.ObjectId(filter.eventId);
        }
        const baseMatch: any = { eventId: eventOidFilter };
        if (filter.category) baseMatch.category = filter.category;

        const emptyCond = (field: string) => ({ $or: [{ [field]: { $exists: false } }, { [field]: '' }, { [field]: null }] });

        // Build query filters (search, gender, status, etc.)
        const queryMatch: any = { ...baseMatch };
        if (filter.gender) queryMatch.gender = filter.gender;
        if (filter.ageGroup) queryMatch.ageGroup = filter.ageGroup;
        if (filter.status) queryMatch.status = filter.status;
        const natCond = nationalityGroupCondition(filter.nationality);
        if (natCond) {
            if (!queryMatch.$and) queryMatch.$and = [];
            queryMatch.$and.push(natCond);
        }
        if (filter.chipStatus === 'has') {
            queryMatch.chipCode = { $exists: true, $nin: ['', null] };
        } else if (filter.chipStatus === 'missing') {
            if (!queryMatch.$and) queryMatch.$and = [];
            queryMatch.$and.push({ $or: [{ chipCode: { $exists: false } }, { chipCode: '' }, { chipCode: null }] });
        }
        if (paging?.search || filter.search) {
            const searchTerm = paging?.search || filter.search;
            if (!queryMatch.$and) queryMatch.$and = [];
            queryMatch.$and.push({
                $or: [
                    { bib: { $regex: searchTerm, $options: 'i' } },
                    { firstName: { $regex: searchTerm, $options: 'i' } },
                    { lastName: { $regex: searchTerm, $options: 'i' } },
                ],
            });
        }

        const page = paging?.page || 1;
        const limit = paging?.limit || 50;
        const skip = (page - 1) * limit;
        let sortObj: any = { overallRank: 1, bib: 1 };
        if (filter.sortBy) {
            const dir = filter.sortOrder === 'desc' ? -1 : 1;
            sortObj = { [filter.sortBy]: dir };
        }

        const selectFields = {
            bib: 1, firstName: 1, lastName: 1, firstNameTh: 1, lastNameTh: 1,
            gender: 1, category: 1, ageGroup: 1, age: 1, nationality: 1,
            chipCode: 1, printingCode: 1, rfidTag: 1, status: 1,
            team: 1, teamName: 1, box: 1, shirtSize: 1,
            email: 1, phone: 1, idNo: 1, birthDate: 1,
            emergencyContact: 1, emergencyPhone: 1, medicalInfo: 1,
            bloodType: 1, chronicDiseases: 1, address: 1, province: 1, sourceFile: 1,
            netTime: 1, gunTime: 1, netTimeStr: 1, gunTimeStr: 1, finishTime: 1, lastPassTime: 1,
            overallRank: 1, genderRank: 1, ageGroupRank: 1, categoryRank: 1,
            // Award builder (/admin/award-builder): net-time placings, paces, and the
            // eventId it needs to pull a runner's split records.
            eventId: 1, passedCount: 1, latestCheckpoint: 1,
            athleteId: 1, raceTigerBio: 1,
            genderNetRank: 1, ageGroupNetRank: 1, categoryNetRank: 1, netPace: 1, gunPace: 1,
        };

        // --- FAST PATH: skipStatusCounts & no runnerStatus filter → 1 DB call ---
        if (skipStatusCounts && !filter.runnerStatus) {
            const result = await this.runnerModel.aggregate([
                { $match: queryMatch },
                {
                    $facet: {
                        data: [{ $sort: sortObj }, { $skip: skip }, { $limit: limit }, { $project: selectFields }],
                        total: [{ $count: 'c' }],
                    },
                },
            ]).exec();
            const rf = result[0] || {};
            console.log(`[paged] fast: ${Date.now() - t0}ms`);
            return { data: (rf.data || []) as RunnerDocument[], total: rf.total?.[0]?.c || 0 };
        }

        // --- FULL PATH: dups + status counts + data in 1 $facet (1 DB call) ---
        const facetResult = await this.runnerModel.aggregate([
            { $match: baseMatch },
            {
                $facet: {
                    dupBibs: [
                        { $match: { bib: { $exists: true, $nin: ['', null] } } },
                        { $group: { _id: '$bib', count: { $sum: 1 } } },
                        { $match: { count: { $gt: 1 } } },
                    ],
                    dupChips: [
                        { $match: { chipCode: { $exists: true, $nin: ['', null] } } },
                        { $group: { _id: '$chipCode', count: { $sum: 1 } } },
                        { $match: { count: { $gt: 1 } } },
                    ],
                    totalAll: [{ $count: 'c' }],
                    noBib: [{ $match: { $or: [{ bib: { $exists: false } }, { bib: '' }, { bib: null }] } }, { $count: 'c' }],
                    noChip: [{ $match: { $or: [{ chipCode: { $exists: false } }, { chipCode: '' }, { chipCode: null }] } }, { $count: 'c' }],
                    noName: [{ $match: { $or: [{ firstName: { $exists: false } }, { firstName: '' }, { firstName: null }] } }, { $count: 'c' }],
                    noGender: [{ $match: { $or: [{ gender: { $exists: false } }, { gender: '' }, { gender: null }] } }, { $count: 'c' }],
                    noNat: [{ $match: { $or: [{ nationality: { $exists: false } }, { nationality: '' }, { nationality: null }] } }, { $count: 'c' }],
                    noAge: [{ $match: { $or: [{ ageGroup: { $exists: false } }, { ageGroup: '' }, { ageGroup: null }] } }, { $count: 'c' }],
                    noWave: [{ $match: { $or: [{ box: { $exists: false } }, { box: '' }, { box: null }] } }, { $count: 'c' }],
                },
            },
        ]).exec();

        const fc = (arr: any[]) => arr?.[0]?.c || 0;
        const f = facetResult[0] || {};
        const dupBibs = (f.dupBibs || []).map((d: any) => d._id);
        const dupChips = (f.dupChips || []).map((d: any) => d._id);
        const totalAll = fc(f.totalAll);
        const noBibCount = fc(f.noBib);
        const noChipCount = fc(f.noChip);

        // Count dup documents (need actual count of runners with dup bibs, not just unique dup bibs)
        // Use the dup aggregation results to compute counts
        const dupBibCount = (f.dupBibs || []).reduce((sum: number, d: any) => sum + d.count, 0);
        const dupChipCount = (f.dupChips || []).reduce((sum: number, d: any) => sum + d.count, 0);

        const readyCount = totalAll - noBibCount - dupBibCount - noChipCount - dupChipCount;
        const statusCounts: Record<string, number> = {
            no_bib: noBibCount, dup_bib: dupBibCount, no_chip: noChipCount, dup_chip: dupChipCount,
            no_name: fc(f.noName), no_gender: fc(f.noGender), no_nat: fc(f.noNat), no_age: fc(f.noAge),
            no_wave: fc(f.noWave),
            ready: Math.max(0, readyCount),
        };

        // Apply runnerStatus filter
        const statuses = filter.runnerStatus ? filter.runnerStatus.split(',').map(s => s.trim()) : [];
        if (statuses.length > 0) {
            const statusConditions: any[] = [];
            for (const s of statuses) {
                if (s === 'no_bib') statusConditions.push(emptyCond('bib'));
                if (s === 'dup_bib' && dupBibs.length > 0) statusConditions.push({ bib: { $in: dupBibs } });
                if (s === 'dup_bib' && dupBibs.length === 0) statusConditions.push({ _id: null });
                if (s === 'no_chip') statusConditions.push(emptyCond('chipCode'));
                if (s === 'dup_chip' && dupChips.length > 0) statusConditions.push({ chipCode: { $in: dupChips } });
                if (s === 'dup_chip' && dupChips.length === 0) statusConditions.push({ _id: null });
                if (s === 'no_name') statusConditions.push({ $or: [{ firstName: { $exists: false } }, { firstName: '' }, { firstName: null }] });
                if (s === 'no_gender') statusConditions.push({ $or: [{ gender: { $exists: false } }, { gender: '' }, { gender: null }] });
                if (s === 'no_nat') statusConditions.push(emptyCond('nationality'));
                if (s === 'no_age') statusConditions.push(emptyCond('ageGroup'));
                if (s === 'no_wave') statusConditions.push(emptyCond('box'));
                if (s === 'ready') {
                    statusConditions.push({
                        bib: { $exists: true, $nin: ['', null, ...dupBibs] },
                        chipCode: { $exists: true, $nin: ['', null, ...dupChips] },
                    });
                }
            }
            if (statusConditions.length > 0) {
                if (!queryMatch.$and) queryMatch.$and = [];
                queryMatch.$and.push(...statusConditions);
            }
        }

        // Get filtered data + total (1 more DB call)
        const dataResult = await this.runnerModel.aggregate([
            { $match: queryMatch },
            {
                $facet: {
                    data: [{ $sort: sortObj }, { $skip: skip }, { $limit: limit }, { $project: selectFields }],
                    total: [{ $count: 'c' }],
                },
            },
        ]).exec();

        const df = dataResult[0] || {};
        console.log(`[paged] full: ${Date.now() - t0}ms`);
        return {
            data: (df.data || []) as RunnerDocument[],
            total: df.total?.[0]?.c || 0,
            dupBibs, dupChips, statusCounts,
        };
    }

    /** Count runners by nationality group (Thai vs foreign) for a campaign, optionally scoped to a category. */
    async getNationalityCounts(
        campaignId: string,
        category?: string,
    ): Promise<{ thai: number; foreign: number; total: number }> {
        if (!campaignId || !Types.ObjectId.isValid(campaignId)) {
            return { thai: 0, foreign: 0, total: 0 };
        }
        const campaignOid = new Types.ObjectId(campaignId);
        const events = await (this.runnerModel.db.model('Event') as any)
            .find({ $or: [{ campaignId: campaignOid }, { campaignId: campaignId }] })
            .select('_id').lean().exec();
        const eventIds = events.map((e: any) => new Types.ObjectId(String(e._id)));
        eventIds.push(campaignOid);

        const match: any = { eventId: { $in: eventIds } };
        if (category) match.category = category;

        const grouped = await this.runnerModel.aggregate([
            { $match: match },
            { $group: { _id: '$nationality', count: { $sum: 1 } } },
        ]).exec();

        let thai = 0, foreign = 0, total = 0;
        for (const g of grouped) {
            const n = g.count || 0;
            total += n;
            if (isThaiNationality(g._id)) thai += n; else foreign += n;
        }
        return { thai, foreign, total };
    }

    async deleteMany(ids: string[]): Promise<{ deletedCount: number }> {
        const result = await this.runnerModel.deleteMany({ _id: { $in: ids.map(id => new Types.ObjectId(id)) } }).exec();
        return { deletedCount: result.deletedCount || 0 };
    }

    async findOne(id: string): Promise<RunnerDocument> {
        const runner = await this.runnerModel.findById(id).exec();
        if (!runner) throw new NotFoundException('Runner not found');
        return runner;
    }

    async findByBib(eventId: string, bib: string): Promise<RunnerDocument | null> {
        return this.runnerModel.findOne({
            eventId: new Types.ObjectId(eventId),
            bib,
        }).lean().exec() as Promise<RunnerDocument | null>;
    }

    async findByAthleteId(eventId: string, athleteId: string): Promise<RunnerDocument | null> {
        return this.runnerModel.findOne({
            eventId: new Types.ObjectId(eventId),
            athleteId,
        }).lean().exec() as Promise<RunnerDocument | null>;
    }

    async findByRfid(eventId: string, rfidTag: string): Promise<RunnerDocument | null> {
        return this.runnerModel.findOne({
            eventId: new Types.ObjectId(eventId),
            $or: [{ rfidTag }, { chipCode: rfidTag }],
        }).lean().exec() as Promise<RunnerDocument | null>;
    }

    async findByChipCode(eventId: string, chipCode: string): Promise<RunnerDocument | null> {
        return this.runnerModel.findOne({
            eventId: new Types.ObjectId(eventId),
            chipCode,
        }).lean().exec() as Promise<RunnerDocument | null>;
    }

    /** Lookup runner by BIB, chipCode, or printingCode across all events in a campaign */
    async findByAnyCode(
        eventIds: string[],
        code: string,
    ): Promise<RunnerDocument | null> {
        const objectIds = eventIds
            .filter((id): id is string => Boolean(id) && Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id));
        if (!objectIds.length) return null;

        return this.runnerModel.findOne({
            eventId: { $in: objectIds },
            $or: [
                { bib: code },
                { chipCode: code },
                { printingCode: code },
                { rfidTag: code },
                { idNo: code },
            ],
        }).lean().exec() as Promise<RunnerDocument | null>;
    }

    private async resolveLookupEventIds(campaignOrEventId?: string): Promise<Types.ObjectId[]> {
        if (!campaignOrEventId || !Types.ObjectId.isValid(campaignOrEventId)) return [];
        const id = new Types.ObjectId(campaignOrEventId);
        const eventIds = [id];
        const events = await this.eventModel
            .find({ $or: [{ campaignId: id }, { campaignId: campaignOrEventId }] })
            .select('_id')
            .lean()
            .exec();
        for (const event of events) {
            const eventId = (event as any)._id;
            if (Types.ObjectId.isValid(eventId)) eventIds.push(new Types.ObjectId(eventId));
        }
        const seen = new Set<string>();
        return eventIds.filter(eventId => {
            const key = eventId.toString();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    /** Record an e-slip download for a runner: bump the counter and stamp the time.
     *  Returns the new download count (0 if the runner id is invalid/not found). */
    async incrementEslipDownload(runnerId: string): Promise<number> {
        if (!runnerId || !Types.ObjectId.isValid(runnerId)) return 0;
        const updated = await this.runnerModel
            .findByIdAndUpdate(
                runnerId,
                { $inc: { eslipDownloadCount: 1 }, $set: { eslipLastDownloadedAt: new Date() } },
                { new: true },
            )
            .select('eslipDownloadCount')
            .lean()
            .exec();
        return (updated as any)?.eslipDownloadCount || 0;
    }

    /** Aggregate e-slip download stats across every event in a campaign (or a single event).
     *  totalDownloads = sum of all downloads; uniqueRunners = distinct runners downloaded ≥1. */
    async getEslipDownloadStats(
        campaignOrEventId: string,
    ): Promise<{ totalDownloads: number; uniqueRunners: number }> {
        const eventIds = await this.resolveLookupEventIds(campaignOrEventId);
        if (!eventIds.length) return { totalDownloads: 0, uniqueRunners: 0 };
        const result = await this.runnerModel.aggregate([
            { $match: { eventId: { $in: eventIds }, eslipDownloadCount: { $gt: 0 } } },
            {
                $group: {
                    _id: null,
                    totalDownloads: { $sum: '$eslipDownloadCount' },
                    uniqueRunners: { $sum: 1 },
                },
            },
        ]);
        const row = result[0] || {};
        return {
            totalDownloads: row.totalDownloads || 0,
            uniqueRunners: row.uniqueRunners || 0,
        };
    }

    /** Global lookup: find runner by BIB, chipCode, printingCode or rfidTag (case-insensitive).
     *  RFID scanners output the full tag (e.g. 24 hex chars) but the DB may store
     *  only the last 8 chars as chipCode. Handles both directions of partial matching.
     *  When campaign/event scope is provided, results are scoped to that campaign's events
     *  so RaceTiger-synced runners stored under sub-events are also discoverable. */
    async findByAnyCodeGlobal(code: string, campaignOrEventId?: string): Promise<RunnerDocument | null> {
        if (!code) return null;
        const normalizedCode = code.trim();
        if (!normalizedCode) return null;
        const escaped = normalizedCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactCI = new RegExp(`^${escaped}$`, 'i');

        const eventScope: Record<string, any> = {};
        if (campaignOrEventId) {
            const eventIds = await this.resolveLookupEventIds(campaignOrEventId);
            if (!eventIds.length) return null;
            eventScope.eventId = { $in: eventIds };
        }

        // 1. Try exact match first (BIB, full chipCode, printingCode, rfidTag)
        const exact = await this.runnerModel.findOne({
            ...eventScope,
            $or: [
                { bib: normalizedCode },
                { chipCode: exactCI },
                { printingCode: exactCI },
                { rfidTag: exactCI },
                { idNo: normalizedCode },
            ],
        }).lean().exec() as RunnerDocument | null;
        if (exact) return exact;

        // 2. Partial matching for hex codes (scanner ↔ DB partial match)
        if (normalizedCode.length >= 6 && /^[0-9A-Fa-f]+$/.test(normalizedCode)) {
            // 2a. Extract last 8 chars from scanned code, match against shorter chipCode in DB
            //     e.g. scanned "026F86D3E49528760204FE69" → try chipCode = "0204FE69"
            if (normalizedCode.length > 8) {
                const last8 = normalizedCode.slice(-8);
                const last8Escaped = last8.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const last8CI = new RegExp(`^${last8Escaped}$`, 'i');
                const byLast8 = await this.runnerModel.findOne({
                    ...eventScope,
                    $or: [
                        { chipCode: last8CI },
                        { printingCode: last8CI },
                        { rfidTag: last8CI },
                    ],
                }).lean().exec() as RunnerDocument | null;
                if (byLast8) return byLast8;
            }

            // 2b. Also try: DB chipCode ends with scanned code (opposite direction)
            const endsWith = new RegExp(`${escaped}$`, 'i');
            const partial = await this.runnerModel.findOne({
                ...eventScope,
                $or: [
                    { chipCode: endsWith },
                    { rfidTag: endsWith },
                ],
            }).lean().exec() as RunnerDocument | null;
            if (partial) return partial;
        }

        return null;
    }

    /**
     * Stamp a bib-check scan on a runner. `checkInTime` keeps the FIRST scan
     * (that's the moment the athlete actually collected their BIB);
     * `lastCheckInTime` / `checkInCount` track repeat scans.
     */
    async markCheckedIn(runnerId: any): Promise<void> {
        if (!runnerId) return;
        const now = new Date();
        // Plain update operators only — Mongoose 9 rejects an aggregation-pipeline
        // update unless `updatePipeline` is set, and a throw here would turn a
        // successful scan into a 500 ("Runner Not Found" on the scanning screen).
        await this.runnerModel.updateOne(
            { _id: runnerId },
            { $set: { lastCheckInTime: now }, $inc: { checkInCount: 1 } },
        ).exec();
        // checkInTime keeps the FIRST scan, so only stamp it while it is still empty
        await this.runnerModel.updateOne(
            { _id: runnerId, $or: [{ checkInTime: null }, { checkInTime: { $exists: false } }] },
            { $set: { checkInTime: now } },
        ).exec();
    }

    /** Everyone who has been scanned at a bib-check station, newest first. */
    async getCheckedIn(campaignOrEventId: string) {
        const eventIds = await this.resolveLookupEventIds(campaignOrEventId);
        if (!eventIds.length) return [];
        return this.runnerModel
            .find({
                eventId: { $in: eventIds },
                checkInTime: { $exists: true, $ne: null },
            })
            .select('bib firstName lastName firstNameTh lastNameTh gender age ageGroup category team eventId checkInTime lastCheckInTime checkInCount')
            .sort({ checkInTime: -1 })
            .lean()
            .exec();
    }

    /** Batch-update timing/score fields for multiple runners in a single bulkWrite */
    async bulkUpdateTiming(ops: Array<{ id: any; data: Record<string, any> }>): Promise<number> {
        if (!ops.length) return 0;
        const bulkOps = ops.map(op => ({
            updateOne: {
                filter: { _id: op.id },
                update: { $set: op.data },
            },
        }));
        const BATCH_SIZE = 500;
        let modified = 0;
        for (let i = 0; i < bulkOps.length; i += BATCH_SIZE) {
            const batch = bulkOps.slice(i, i + BATCH_SIZE);
            const res = await this.runnerModel.bulkWrite(batch as any, { ordered: false });
            modified += res.modifiedCount || 0;
        }
        return modified;
    }

    /**
     * Auto-DQ finishers who never crossed the START line — the automatic equivalent of an
     * admin manually setting DQ for a "finished but no Start" runner.
     *
     * A runner is set to 'dq' when their status is an AUTO 'finished' (isManualStatus !== true)
     * and they have no timing record at a START checkpoint. Manually-set statuses are never
     * touched, and we intentionally do NOT set isManualStatus, so if a START record arrives
     * later the normal sync/scan promotion restores them to 'finished'.
     *
     * Safety guard: if not a single runner in the event has a START record (e.g. a gun-start
     * event with no START mat, or RaceTiger naming the start split something else), the rule is
     * skipped entirely so we never disqualify a whole field.
     *
     * @param startNames START checkpoint names to match, case-insensitive (defaults to ['START'])
     * @returns number of runners newly set to DQ
     */
    private static isStoppedStatus(status: unknown): boolean {
        return ['dnf', 'dns', 'dq'].includes(String(status || '').toLowerCase());
    }

    /**
     * The note the system wrote when it stopped the runner ("Auto DQ: finished without a
     * START record"), sent back unchanged because the edit form pre-fills it. Once staff lift
     * that stop it no longer applies — keeping it would read "FINISH · Auto DQ: …".
     * A note the admin typed or changed is kept.
     */
    private static isLeftoverSystemNote(incoming: string | undefined, existing: string | undefined): boolean {
        const cur = String(existing || '').trim();
        if (!/^auto\b/i.test(cur)) return false;
        return incoming === undefined || String(incoming).trim() === cur;
    }

    async autoDqFinishersWithoutStart(eventId: string, startNames: string[] = ['START']): Promise<number> {
        if (!Types.ObjectId.isValid(eventId)) return 0;
        const eventOid = new Types.ObjectId(eventId);
        const upperNames = Array.from(new Set(startNames.map(n => String(n || '').toUpperCase()).filter(Boolean)));
        if (upperNames.length === 0) upperNames.push('START');

        // runnerIds that have a START timing record (checkpoint name matched case-insensitively)
        const started = await this.timingModel.aggregate([
            { $match: { eventId: eventOid } },
            { $project: { runnerId: 1, cp: { $toUpper: '$checkpoint' } } },
            { $match: { cp: { $in: upperNames } } },
            { $group: { _id: '$runnerId' } },
        ]);
        const startedIds = new Set(started.map((r: { _id: unknown }) => String(r._id)));
        // No START records anywhere → this event has no start line to miss. Never DQ.
        if (startedIds.size === 0) return 0;

        const finishers = await this.runnerModel.find({
            eventId: eventOid,
            status: 'finished',
            isManualStatus: { $ne: true },
        }).select('_id').lean().exec() as Array<{ _id: Types.ObjectId }>;

        const toDqIds = finishers
            .map(r => r._id)
            .filter(id => !startedIds.has(String(id)));
        if (toDqIds.length === 0) return 0;

        const res = await this.runnerModel.updateMany(
            { _id: { $in: toDqIds } },
            {
                $set: {
                    status: 'dq',
                    statusChangedBy: 'auto-dq-no-start',
                    statusChangedAt: new Date(),
                    statusNote: 'Auto DQ: finished without a START record',
                },
            },
        ).exec();
        return res.modifiedCount || 0;
    }

    /**
     * Direct $set of derived/aggregate fields without triggering the FINISH
     * TimingRecord mirror logic that update() performs. Intended for callers
     * (e.g. TimingService) that are already the source of truth for these
     * fields and just need to push them onto the Runner doc.
     */
    async setAggregates(id: string, fields: Record<string, unknown>): Promise<void> {
        if (!fields || Object.keys(fields).length === 0) return;
        await this.runnerModel.findByIdAndUpdate(id, { $set: fields }).exec();
    }

    /**
     * The Event a runner must live on to actually race a given category.
     *
     * A campaign has one Event per race distance, and everything that decides a
     * result — checkpoint mappings, TimingRecords, and the RANK/GEN/AGE pools on
     * both the public results page and updateRankings() — is scoped by eventId,
     * NOT by the category string. So relabelling a runner "25K" → "15K" without
     * moving their eventId leaves them ranked against the field they no longer
     * run, and inflates every 25K placing behind them by one.
     *
     * Resolved from the data rather than from campaign config: whichever sibling
     * Event most of that category's runners already sit on is by definition the
     * right one, and it stays correct however the RaceTiger mapping is set up.
     * Returns null when the campaign has a single event (category is only a label
     * there) or when the target category has no runners to learn from.
     */
    private async resolveEventIdForCategory(currentEventId: any, category: string): Promise<string | null> {
        const target = String(category || '').trim();
        if (!target) return null;
        try {
            const current = await this.eventModel.findById(currentEventId).select({ campaignId: 1 }).lean().exec();
            const campaignId = (current as any)?.campaignId;
            if (!campaignId) return null;

            const siblings = await this.eventModel
                .find({ $or: [{ campaignId }, { campaignId: String(campaignId) }] })
                .select({ _id: 1 })
                .lean()
                .exec();
            if (siblings.length < 2) return null;
            const siblingIds = siblings.map((e: any) => new Types.ObjectId(String(e._id)));

            const tally = await this.runnerModel.aggregate([
                { $match: { eventId: { $in: siblingIds }, category: target } },
                { $group: { _id: '$eventId', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 1 },
            ]).exec();
            const winner = tally[0]?._id;
            return winner ? String(winner) : null;
        } catch {
            return null;
        }
    }

    async update(id: string, updateData: any, changedBy?: string): Promise<RunnerDocument | null> {
        const before = await this.runnerModel.findById(id).lean().exec();
        if (!before) return null;

        // `changedBy` is the admin-edit marker: the PUT /runners/:id route always supplies it,
        // while internal callers (TimingService scan ingestion, public-api bulk moves) never do.
        // Only human edits are audited and allowed to claim ownership of a field from the sync.
        const isAdminEdit = !!(changedBy && changedBy.trim());

        // Diff against the whitelist of auditable fields — only fields that actually changed
        // get logged (and, for bio fields, flagged as manually-edited), since the edit form
        // re-submits the whole record on every save.
        const logChanges: { field: string; oldValue: string; newValue: string }[] = [];
        for (const field of (isAdminEdit ? LOGGED_FIELDS : [])) {
            if (!Object.prototype.hasOwnProperty.call(updateData, field)) continue;
            const oldStr = toLoggableValue((before as any)[field], field);
            const newStr = toLoggableValue(updateData[field], field);
            if (oldStr === newStr) continue;
            logChanges.push({ field, oldValue: oldStr, newValue: newStr });
        }
        const bioChanges = logChanges.filter(c => PROTECTED_BIO_FIELDS.includes(c.field));

        const finalUpdate: Record<string, any> = { ...updateData };
        if (bioChanges.length > 0) {
            const protectedFields = new Set<string>((before as any).manuallyEditedFields || []);
            bioChanges.forEach(c => protectedFields.add(c.field));
            finalUpdate.manuallyEditedFields = [...protectedFields];
        }
        if (logChanges.length > 0) {
            finalUpdate.lastEditedBy = changedBy || 'admin';
            finalUpdate.lastEditedAt = new Date();
        }
        // An admin hand-setting the race status owns it from here on: mark it manual so the
        // RaceTiger sync + cutoff scheduler stop promoting it back to a computed value.
        if (logChanges.some(c => c.field === 'status')) {
            finalUpdate.isManualStatus = true;
            finalUpdate.statusChangedBy = changedBy || 'admin';
            finalUpdate.statusChangedAt = new Date();
        }
        // Who vouched that a DNF/DQ runner is back, and when — the flag is a safety
        // record, so it is worth nothing without the name attached.
        if (logChanges.some(c => c.field === 'returnedHome' || c.field === 'returnedHomeNote')) {
            finalUpdate.returnedHomeBy = changedBy || 'admin';
            finalUpdate.returnedHomeAt = new Date();
        }

        // Moving a runner to another race distance is a move between Events, not a
        // relabel — see resolveEventIdForCategory(). Reconciled on any admin edit that
        // submits a category, not only when the value changes, so re-saving a runner
        // whose label and event have already drifted apart is enough to repair them.
        // Resolved before the write so the category and its event land in one update.
        const submittedCategory = isAdminEdit && Object.prototype.hasOwnProperty.call(updateData, 'category')
            ? String(updateData.category || '').trim()
            : '';
        const previousCategory = String((before as any).category || '');
        const previousEventId = String((before as any).eventId || '');
        // An eventId supplied by the caller (the single-runner sync hands over the
        // event RaceTiger puts the runner on) wins; otherwise derive it from the
        // submitted category.
        const targetEventId = Object.prototype.hasOwnProperty.call(updateData, 'eventId') && updateData.eventId
            ? String(updateData.eventId)
            : (submittedCategory ? await this.resolveEventIdForCategory((before as any).eventId, submittedCategory) : null);
        let movedToEventId: string | null = null;
        if (targetEventId && targetEventId !== previousEventId) {
            finalUpdate.eventId = new Types.ObjectId(targetEventId);
            movedToEventId = targetEventId;
        }

        const updated = await this.runnerModel.findByIdAndUpdate(id, finalUpdate, { new: true }).exec();

        if (updated && movedToEventId) {
            // Carry the runner's scan history across with them, otherwise their splits
            // (and the START record that auto-DQ checks for) vanish from every screen,
            // all of which read timing by the runner's *current* eventId.
            try {
                await this.timingModel.updateMany(
                    { runnerId: updated._id, eventId: new Types.ObjectId(previousEventId) },
                    { $set: { eventId: new Types.ObjectId(movedToEventId) } },
                ).exec();
            } catch { /* non-fatal — the runner has still moved */ }

            // Both fields are now short one runner / one runner heavier, so refresh
            // stored placings on each side rather than waiting for the next scan.
            try {
                await this.updateRankings(previousEventId, previousCategory);
                await this.updateRankings(movedToEventId, String(updated.category || submittedCategory));
            } catch { /* non-fatal */ }
        }

        if (updated && logChanges.length > 0) {
            await this.writeEditLog(updated, logChanges, changedBy, 'edit');
        }

        // When the runner's net/gun finish time is edited, mirror it onto the
        // FINISH TimingRecord so /runner/[id]'s checkpoint table shows the same value.
        const touchedFinishFields = ['netTime', 'gunTime', 'elapsedTime', 'finishTime'].some(
            k => Object.prototype.hasOwnProperty.call(updateData, k),
        );
        if (updated && touchedFinishFields) {
            try {
                const finishUpdate: Record<string, unknown> = {};
                let newNetTime: number | null = null;
                if (Object.prototype.hasOwnProperty.call(updateData, 'netTime')) {
                    const v = Number(updateData.netTime) || 0;
                    finishUpdate.netTime = v;
                    finishUpdate.elapsedTime = v;
                    newNetTime = v;
                }
                if (Object.prototype.hasOwnProperty.call(updateData, 'gunTime')) {
                    finishUpdate.gunTime = Number(updateData.gunTime) || 0;
                }
                if (Object.prototype.hasOwnProperty.call(updateData, 'elapsedTime')
                    && !Object.prototype.hasOwnProperty.call(updateData, 'netTime')) {
                    const v = Number(updateData.elapsedTime) || 0;
                    finishUpdate.elapsedTime = v;
                    if (newNetTime == null) newNetTime = v;
                }
                if (Object.prototype.hasOwnProperty.call(updateData, 'finishTime') && updateData.finishTime) {
                    finishUpdate.scanTime = new Date(updateData.finishTime);
                    // If only finishTime was edited (no explicit netTime/elapsedTime),
                    // derive net time from finishTime - runner.startTime so the runner's
                    // displayed Net/Gun times update automatically.
                    if (newNetTime == null) {
                        const startMs = updated.startTime ? new Date(updated.startTime).getTime() : 0;
                        const finishMs = new Date(updateData.finishTime).getTime();
                        if (startMs > 0 && Number.isFinite(finishMs) && finishMs >= startMs) {
                            const derived = finishMs - startMs;
                            newNetTime = derived;
                            finishUpdate.netTime = derived;
                            finishUpdate.elapsedTime = derived;
                            await this.runnerModel.findByIdAndUpdate(id, {
                                $set: { netTime: derived, elapsedTime: derived },
                            }).exec();
                        }
                    }
                }
                if (Object.keys(finishUpdate).length > 0) {
                    // Load all timing records for this runner so we can recompute
                    // splitTime on the FINISH row relative to the previous checkpoint,
                    // and refresh pace strings that depend on the new net time.
                    const records = await this.timingModel
                        .find({ eventId: updated.eventId, runnerId: updated._id })
                        .sort({ order: 1 })
                        .lean()
                        .exec() as any[];
                    const finishIdx = records.findIndex(r => /^finish$/i.test(String(r.checkpoint || '')));
                    const finishRec = finishIdx >= 0 ? records[finishIdx] : null;
                    const prevRec = finishIdx > 0 ? records[finishIdx - 1] : null;

                    if (newNetTime != null && finishRec) {
                        const prevNet = prevRec ? Number(prevRec.netTime ?? prevRec.elapsedTime ?? 0) : 0;
                        const split = Math.max(0, newNetTime - prevNet);
                        finishUpdate.splitTime = split;

                        // Recompute pace strings when distance is known. If not, clear
                        // them so the frontend falls back to its own computation.
                        const finishDist = Number(finishRec.distanceFromStart) || 0;
                        const legDist = Number(finishRec.legDistance)
                            || (prevRec && finishRec.distanceFromStart != null && prevRec.distanceFromStart != null
                                ? Math.max(0, Number(finishRec.distanceFromStart) - Number(prevRec.distanceFromStart))
                                : 0);
                        const fmtPace = (ms: number, km: number): string => {
                            if (!(ms > 0) || !(km > 0)) return '';
                            const totalSec = ms / 1000 / km;
                            const m = Math.floor(totalSec / 60);
                            const s = Math.round(totalSec - m * 60);
                            return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
                        };
                        finishUpdate.netPace = fmtPace(newNetTime, finishDist);
                        finishUpdate.splitPace = fmtPace(split, legDist);
                        const gunMs = Object.prototype.hasOwnProperty.call(updateData, 'gunTime')
                            ? Number(updateData.gunTime) || 0
                            : Number(finishRec.gunTime) || 0;
                        finishUpdate.gunPace = fmtPace(gunMs, finishDist);
                    }

                    await this.timingModel.updateOne(
                        {
                            eventId: updated.eventId,
                            runnerId: updated._id,
                            checkpoint: { $regex: /^finish$/i },
                        },
                        { $set: finishUpdate },
                    ).exec();
                }
            } catch { /* non-fatal */ }
        }

        return updated;
    }

    /**
     * Append one entry to the permanent runner audit trail.
     *
     * Never throws — an audit write must not be able to fail the edit that triggered it.
     */
    private async writeEditLog(
        runner: { _id: any; bib: string; eventId?: any; firstName?: string; lastName?: string; firstNameTh?: string; lastNameTh?: string; category?: string },
        changes: { field: string; oldValue: string; newValue: string }[],
        changedBy?: string,
        source: 'edit' | 'status' | 'bulk-status' | 'restore' = 'edit',
        note?: string,
    ): Promise<void> {
        if (!changes.length) return;
        try {
            await this.runnerEditLogModel.create({
                runnerId: runner._id,
                eventId: runner.eventId,
                bib: runner.bib,
                runnerName: [runner.firstName, runner.lastName].filter(Boolean).join(' ').trim()
                    || [runner.firstNameTh, runner.lastNameTh].filter(Boolean).join(' ').trim(),
                category: runner.category,
                changedBy: changedBy || 'admin',
                source,
                note: note || '',
                changes,
            });
        } catch { /* non-fatal — audit must never block the edit */ }
    }

    /** Same as writeEditLog but for many runners at once (bulk status changes). */
    private async writeEditLogsBulk(entries: Array<{
        runner: any;
        changes: { field: string; oldValue: string; newValue: string }[];
        changedBy?: string;
        source: 'edit' | 'status' | 'bulk-status' | 'restore';
        note?: string;
    }>): Promise<void> {
        const docs = entries
            .filter(e => e.changes.length > 0)
            .map(e => ({
                runnerId: e.runner._id,
                eventId: e.runner.eventId,
                bib: e.runner.bib,
                runnerName: [e.runner.firstName, e.runner.lastName].filter(Boolean).join(' ').trim()
                    || [e.runner.firstNameTh, e.runner.lastNameTh].filter(Boolean).join(' ').trim(),
                category: e.runner.category,
                changedBy: e.changedBy || 'admin',
                source: e.source,
                note: e.note || '',
                changes: e.changes,
            }));
        if (!docs.length) return;
        try {
            await this.runnerEditLogModel.insertMany(docs, { ordered: false });
        } catch { /* non-fatal */ }
    }

    async getEditLogs(runnerId: string): Promise<RunnerEditLogDocument[]> {
        return this.runnerEditLogModel
            .find({ runnerId: new Types.ObjectId(runnerId) })
            .sort({ changedAt: -1 })
            .limit(100)
            .lean()
            .exec() as unknown as Promise<RunnerEditLogDocument[]>;
    }

    /** Resolve a campaign/event scope to the list of event ObjectIds it covers. */
    private async resolveScopeEventOids(campaignId?: string, eventId?: string): Promise<Types.ObjectId[] | null> {
        if (eventId && Types.ObjectId.isValid(eventId)) {
            return [new Types.ObjectId(eventId)];
        }
        if (campaignId && Types.ObjectId.isValid(campaignId)) {
            const campaignOid = new Types.ObjectId(campaignId);
            const events = await (this.runnerModel.db.model('Event') as any)
                .find({ $or: [{ campaignId: campaignOid }, { campaignId }] })
                .select('_id').lean().exec();
            const oids = events.map((e: any) => new Types.ObjectId(String(e._id)));
            // Legacy rows stored the campaign id directly in eventId — keep them reachable.
            oids.push(campaignOid);
            return oids;
        }
        return null;
    }

    /**
     * Mongo filter matching every log entry inside a campaign/event scope.
     *
     * Matches on the log's own `eventId` (set on write) OR on the runners currently in
     * scope — so history written before `eventId` existed on the schema is still found.
     */
    private async buildLogScopeFilter(campaignId?: string, eventId?: string): Promise<any | null> {
        const eventOids = await this.resolveScopeEventOids(campaignId, eventId);
        if (!eventOids || eventOids.length === 0) return null;

        const runnerIds = await this.runnerModel
            .find({ eventId: { $in: eventOids } })
            .select('_id')
            .lean()
            .exec();

        return {
            $or: [
                { eventId: { $in: eventOids } },
                { runnerId: { $in: runnerIds.map(r => r._id) } },
            ],
        };
    }

    /** All edit-log entries for every runner in a campaign (or a single event), newest first, with runner name/bib attached. */
    async getEditLogsByScope(campaignId?: string, eventId?: string, limit = 1000): Promise<any[]> {
        const filter = await this.buildLogScopeFilter(campaignId, eventId);
        if (!filter) return [];

        return this.runnerEditLogModel
            .find(filter)
            .sort({ changedAt: -1 })
            .limit(Math.min(Math.max(Number(limit) || 1000, 1), 5000))
            .populate('runnerId', 'bib firstName lastName firstNameTh lastNameTh category status')
            .lean()
            .exec();
    }

    /**
     * Per-runner rollup of the audit trail, with drift detection.
     *
     * For each runner that was ever hand-edited we take the newest logged value of every
     * field ("expected" — what the admin last set) and compare it against what's on the
     * Runner doc right now ("current"). A mismatch means something — almost always a
     * RaceTiger sync — overwrote the admin's edit, and that runner can be restored.
     */
    async getEditSummaryByScope(campaignId?: string, eventId?: string): Promise<any[]> {
        const filter = await this.buildLogScopeFilter(campaignId, eventId);
        if (!filter) return [];

        // Oldest → newest so later entries naturally overwrite earlier ones per field.
        const logs = await this.runnerEditLogModel
            .find(filter)
            .sort({ changedAt: 1 })
            .lean()
            .exec() as any[];
        if (!logs.length) return [];

        const eventOids = (await this.resolveScopeEventOids(campaignId, eventId)) || [];
        const runners = await this.runnerModel
            .find({ eventId: { $in: eventOids } })
            .select([...new Set([...LOGGED_FIELDS, 'bib', 'eventId', 'firstName', 'lastName', 'firstNameTh', 'lastNameTh', 'category', 'isManualStatus', 'manuallyEditedFields'])].join(' '))
            .lean()
            .exec() as any[];

        const runnerById = new Map<string, any>();
        const runnerByEventBib = new Map<string, any>();
        for (const r of runners) {
            runnerById.set(String(r._id), r);
            runnerByEventBib.set(`${String(r.eventId)}:${String(r.bib)}`, r);
        }

        const eventNameById = new Map<string, string>();
        try {
            const events = await (this.runnerModel.db.model('Event') as any)
                .find({ _id: { $in: eventOids } }).select('_id name').lean().exec();
            for (const ev of events) eventNameById.set(String(ev._id), ev.name || '');
        } catch { /* event names are cosmetic */ }

        // Group by bib within an event — stable across the sync's delete/re-insert cycle.
        const groups = new Map<string, any>();
        for (const log of logs) {
            // Prefer the live runner doc; fall back to bib matching when the log points at a
            // runner id that a clean-slate sync has since replaced.
            const live = runnerById.get(String(log.runnerId))
                || (log.eventId ? runnerByEventBib.get(`${String(log.eventId)}:${String(log.bib)}`) : undefined);
            const key = live ? String(live._id) : `orphan:${String(log.eventId || '')}:${log.bib}`;

            let g = groups.get(key);
            if (!g) {
                g = {
                    key,
                    runnerId: live ? String(live._id) : null,
                    exists: !!live,
                    bib: log.bib,
                    eventId: String(live?.eventId || log.eventId || ''),
                    eventName: eventNameById.get(String(live?.eventId || log.eventId || '')) || '',
                    name: '',
                    category: live?.category || log.category || '',
                    currentStatus: live?.status || '',
                    editCount: 0,
                    editors: [] as string[],
                    firstEditedAt: log.changedAt,
                    lastEditedAt: log.changedAt,
                    fieldMap: new Map<string, any>(),
                };
                groups.set(key, g);
            }

            g.name = live
                ? ([live.firstName, live.lastName].filter(Boolean).join(' ').trim()
                    || [live.firstNameTh, live.lastNameTh].filter(Boolean).join(' ').trim())
                : (log.runnerName || g.name);
            g.editCount += 1;
            g.lastEditedAt = log.changedAt;
            g.lastEditedBy = log.changedBy;
            if (log.changedBy && !g.editors.includes(log.changedBy)) g.editors.push(log.changedBy);

            for (const c of (log.changes || [])) {
                g.fieldMap.set(c.field, {
                    field: c.field,
                    // originalValue = the pre-edit value from the FIRST time this field was touched
                    originalValue: g.fieldMap.get(c.field)?.originalValue ?? c.oldValue,
                    expected: c.newValue,
                    editedAt: log.changedAt,
                    editedBy: log.changedBy,
                    source: log.source || 'edit',
                });
            }
        }

        const out: any[] = [];
        for (const g of groups.values()) {
            const live = g.runnerId ? runnerById.get(g.runnerId) : null;
            const fields = [...g.fieldMap.values()].map((f: any) => {
                const current = live ? toLoggableValue(live[f.field], f.field) : '';
                // Re-normalise the stored log value too — entries written before the
                // field-aware canonicalisation hold raw form strings (e.g. '2005-01-12').
                const expected = toLoggableValue(f.expected, f.field);
                return {
                    ...f,
                    expected,
                    current,
                    // An orphaned runner (deleted, never re-imported) can't be compared — not drift.
                    drifted: !!live && current !== expected,
                };
            });
            const { fieldMap, ...rest } = g;
            out.push({
                ...rest,
                fields,
                driftedCount: fields.filter((f: any) => f.drifted).length,
            });
        }

        // Runners whose edits were overwritten float to the top — that's what the admin came for.
        out.sort((a, b) => (b.driftedCount - a.driftedCount)
            || (new Date(b.lastEditedAt).getTime() - new Date(a.lastEditedAt).getTime()));
        return out;
    }

    /**
     * Re-apply the admin's last-saved values to ONE runner.
     *
     * Reads the newest logged value of every field for this runner and writes it back,
     * re-arming the sync protection (manuallyEditedFields / isManualStatus) so the next
     * RaceTiger sync leaves it alone. Only fields that currently differ are touched, and
     * the restore itself is written to the audit trail as its own entry.
     */
    async restoreRunnerEdits(runnerId: string, restoredBy?: string, onlyFields?: string[]): Promise<{
        restored: boolean;
        bib: string;
        applied: { field: string; from: string; to: string }[];
    }> {
        if (!Types.ObjectId.isValid(runnerId)) {
            throw new NotFoundException(`Invalid runner id: ${runnerId}`);
        }
        const runner = await this.runnerModel.findById(runnerId).lean().exec() as any;
        if (!runner) throw new NotFoundException(`Runner ${runnerId} not found`);

        // Match this runner's history by id OR by event+bib, so history from before a
        // clean-slate sync (which re-created the runner with a new _id) is still found.
        const logs = await this.runnerEditLogModel
            .find({
                $or: [
                    { runnerId: runner._id },
                    { eventId: runner.eventId, bib: runner.bib },
                ],
                source: { $ne: 'restore' },
            })
            .sort({ changedAt: 1 })
            .lean()
            .exec() as any[];

        const wanted = new Map<string, string>();
        for (const log of logs) {
            for (const c of (log.changes || [])) {
                if (onlyFields && onlyFields.length > 0 && !onlyFields.includes(c.field)) continue;
                if (!LOGGED_FIELDS.includes(c.field)) continue;
                wanted.set(c.field, c.newValue);
            }
        }
        if (wanted.size === 0) {
            return { restored: false, bib: runner.bib, applied: [] };
        }

        const set: Record<string, unknown> = {};
        const applied: { field: string; from: string; to: string }[] = [];
        const logChanges: { field: string; oldValue: string; newValue: string }[] = [];
        for (const [field, rawExpected] of wanted) {
            const current = toLoggableValue(runner[field], field);
            const expected = toLoggableValue(rawExpected, field);
            if (current === expected) continue;
            set[field] = coerceLoggedValue(field, expected);
            applied.push({ field, from: current, to: expected });
            logChanges.push({ field, oldValue: current, newValue: expected });
        }
        if (applied.length === 0) {
            return { restored: false, bib: runner.bib, applied: [] };
        }

        // Re-arm sync protection for everything we just put back.
        const protectedFields = new Set<string>(runner.manuallyEditedFields || []);
        for (const { field } of applied) {
            if (PROTECTED_BIO_FIELDS.includes(field)) protectedFields.add(field);
        }
        set.manuallyEditedFields = [...protectedFields];
        set.lastEditedBy = restoredBy || 'admin';
        set.lastEditedAt = new Date();
        if (Object.prototype.hasOwnProperty.call(set, 'status')) {
            set.isManualStatus = true;
            set.statusChangedBy = restoredBy || 'admin';
            set.statusChangedAt = new Date();
        }

        const updated = await this.runnerModel
            .findByIdAndUpdate(runnerId, { $set: set }, { new: true })
            .lean().exec() as any;

        await this.writeEditLog(
            { ...runner, _id: runner._id },
            logChanges,
            restoredBy,
            'restore',
            'กู้คืนค่าที่แอดมินแก้ไขไว้ (Restore admin edits)',
        );

        return { restored: true, bib: updated?.bib || runner.bib, applied };
    }

    /**
     * Permanently clear the audit trail for a campaign/event (or a single log entry).
     *
     * The only way log entries are ever removed — nothing else in the system deletes them.
     */
    async deleteEditLogsByScope(campaignId?: string, eventId?: string, logId?: string): Promise<{ deleted: number }> {
        if (logId) {
            if (!Types.ObjectId.isValid(logId)) return { deleted: 0 };
            const res = await this.runnerEditLogModel.deleteOne({ _id: new Types.ObjectId(logId) }).exec();
            return { deleted: res.deletedCount || 0 };
        }
        const filter = await this.buildLogScopeFilter(campaignId, eventId);
        if (!filter) return { deleted: 0 };
        const res = await this.runnerEditLogModel.deleteMany(filter).exec();
        return { deleted: res.deletedCount || 0 };
    }

    /**
     * Re-point edit logs at the freshly re-imported runners after a clean-slate sync.
     *
     * The RaceTiger sync deletes every runner and re-inserts them, so each runner gets a
     * brand-new `_id`. Edit logs reference runners by `runnerId`, which would leave them
     * orphaned (and invisible in the "Edited List") after every sync. We heal the link by
     * matching on `bib` — stable across syncs — but only for logs that belonged to the runners
     * we just deleted (`oldRunnerIds`), so we never touch logs from other events/campaigns that
     * happen to reuse the same bib number.
     */
    async relinkEditLogsByBib(oldRunnerIds: Types.ObjectId[], eventOids: Types.ObjectId[]): Promise<number> {
        if (!oldRunnerIds.length || !eventOids.length) return 0;

        const logs = await this.runnerEditLogModel
            .find({ runnerId: { $in: oldRunnerIds } })
            .select('_id bib runnerId eventId')
            .lean()
            .exec();
        if (!logs.length) return 0;

        const runners = await this.runnerModel
            .find({ eventId: { $in: eventOids } })
            .select('_id bib eventId')
            .lean()
            .exec();
        const bibToRunner = new Map<string, { _id: Types.ObjectId; eventId: Types.ObjectId }>();
        for (const r of runners) {
            if (r.bib != null) bibToRunner.set(String(r.bib), { _id: r._id as Types.ObjectId, eventId: r.eventId as Types.ObjectId });
        }

        const ops: any[] = [];
        for (const log of logs) {
            const match = bibToRunner.get(String(log.bib));
            if (!match) continue;
            const set: Record<string, unknown> = {};
            if (String((log as any).runnerId) !== String(match._id)) set.runnerId = match._id;
            // Backfill eventId on history written before the field existed on the schema.
            if (!(log as any).eventId) set.eventId = match.eventId;
            if (Object.keys(set).length > 0) {
                ops.push({ updateOne: { filter: { _id: log._id }, update: { $set: set } } });
            }
        }
        if (!ops.length) return 0;

        await this.runnerEditLogModel.bulkWrite(ops, { ordered: false });
        return ops.length;
    }

    // Old updateStatus removed — replaced by new version at bottom with checkpoint + note support

    async updateTiming(
        id: string,
        data: {
            latestCheckpoint?: string;
            netTime?: number;
            elapsedTime?: number;
            finishTime?: Date;
            status?: string;
        }
    ): Promise<RunnerDocument | null> {
        return this.runnerModel.findByIdAndUpdate(id, data, { new: true }).exec();
    }

    async updateRankings(eventId: string, category: string): Promise<void> {
        // Fetch all finished runners (lean for speed)
        const runners = await this.runnerModel
            .find({
                eventId: new Types.ObjectId(eventId),
                category,
                status: 'finished',
            })
            .lean()
            .exec();

        if (runners.length === 0) return;

        // Ranking convention: Overall + Gender placings are decided by GUN time, while
        // Age-group placing is decided by NET (chip) time. Overall is a single combined
        // list (no gender / nationality split). Locally-timed events only store netTime,
        // so each key falls back to the other time when its own is 0.
        const gunKey = (r: any) => (r.gunTime && r.gunTime > 0 ? r.gunTime : (r.netTime && r.netTime > 0 ? r.netTime : Infinity));
        const netKey = (r: any) => (r.netTime && r.netTime > 0 ? r.netTime : (r.gunTime && r.gunTime > 0 ? r.gunTime : Infinity));
        const byGun = [...runners].sort((a, b) => gunKey(a) - gunKey(b));
        const byNet = [...runners].sort((a, b) => netKey(a) - netKey(b));

        // Build a map: runnerId -> { overallRank, genderRank, ageGroupRank }
        const rankMap = new Map<string, { overallRank: number; genderRank: number; ageGroupRank: number }>();
        for (const runner of runners) {
            rankMap.set(runner._id.toString(), { overallRank: 0, genderRank: 0, ageGroupRank: 0 });
        }

        // Overall ranking — by GUN time, combined across both genders and all nationalities
        for (let i = 0; i < byGun.length; i++) {
            rankMap.get(byGun[i]._id.toString())!.overallRank = i + 1;
        }

        // Gender rankings — by GUN time
        for (const gender of ['M', 'F']) {
            const genderRunners = byGun.filter(r => r.gender === gender);
            for (let i = 0; i < genderRunners.length; i++) {
                rankMap.get(genderRunners[i]._id.toString())!.genderRank = i + 1;
            }
        }

        // Age group rankings — by NET time, scoped per gender so M40-49 and F40-49 rank separately
        const ageGroupGenderKeys = [...new Set(byNet.map(r => `${r.gender || ''}::${r.ageGroup || ''}`))];
        for (const key of ageGroupGenderKeys) {
            const [gender, ageGroup] = key.split('::');
            const groupRunners = byNet.filter(r => (r.gender || '') === gender && (r.ageGroup || '') === ageGroup);
            for (let i = 0; i < groupRunners.length; i++) {
                rankMap.get(groupRunners[i]._id.toString())!.ageGroupRank = i + 1;
            }
        }

        // Single bulkWrite instead of N individual updates
        const bulkOps = Array.from(rankMap.entries()).map(([id, ranks]) => ({
            updateOne: {
                filter: { _id: new Types.ObjectId(id) },
                update: { $set: ranks },
            },
        }));

        await this.runnerModel.bulkWrite(bulkOps, { ordered: false });
    }

    /** Category names whose Overall ranking is split by nationality, from the event's campaign. */
    private async getNationalitySplitCategories(eventId: string): Promise<string[]> {
        try {
            const event = await this.eventModel
                .findById(eventId)
                .select({ campaignId: 1 })
                .lean()
                .exec();
            if (!event?.campaignId) return [];
            const campaign = await this.campaignModel
                .findById(event.campaignId)
                .select({ separateOverallNationalityCategories: 1 })
                .lean()
                .exec();
            return Array.isArray(campaign?.separateOverallNationalityCategories)
                ? campaign.separateOverallNationalityCategories
                : [];
        } catch {
            return [];
        }
    }

    // Statistics methods from reference
    async getAllStatusByEvent(eventId: string): Promise<Array<{ status: string; count: number }>> {
        const result = await this.runnerModel.aggregate([
            { $match: { eventId: new Types.ObjectId(eventId) } },
            { $group: { _id: '$status', count: { $sum: 1 } } },
        ]).exec();
        return result.map(r => ({ status: r._id, count: r.count }));
    }

    async getStartersByAge(eventId: string): Promise<any[]> {
        return this.runnerModel.aggregate([
            { $match: { eventId: new Types.ObjectId(eventId), status: { $in: ['in_progress', 'finished'] } } },
            { $group: { _id: '$ageGroup', count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ]).exec();
    }

    async getWithdrawalByAge(eventId: string): Promise<any[]> {
        return this.runnerModel.aggregate([
            { $match: { eventId: new Types.ObjectId(eventId), status: { $in: ['dnf', 'dns'] } } },
            { $group: { _id: '$ageGroup', count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ]).exec();
    }

    async getWithdrawalByCheckpoint(eventId: string): Promise<any[]> {
        return this.runnerModel.aggregate([
            { $match: { eventId: new Types.ObjectId(eventId), status: 'dnf' } },
            { $group: { _id: '$latestCheckpoint', count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ]).exec();
    }

    async getFinishByTime(eventId: string): Promise<any[]> {
        // Use aggregation instead of loading all runners into memory
        return this.runnerModel.aggregate([
            {
                $match: {
                    eventId: new Types.ObjectId(eventId),
                    status: 'finished',
                    netTime: { $exists: true, $gt: 0 },
                },
            },
            {
                $project: {
                    hourBucket: { $floor: { $divide: ['$netTime', 3600000] } },
                },
            },
            {
                $group: {
                    _id: '$hourBucket',
                    count: { $sum: 1 },
                },
            },
            { $sort: { _id: 1 } },
            {
                $project: {
                    _id: 0,
                    timeRange: {
                        $concat: [
                            { $toString: '$_id' }, 'h-',
                            { $toString: { $add: ['$_id', 1] } }, 'h',
                        ],
                    },
                    count: 1,
                },
            },
        ]).exec();
    }

    async getParticipantWithStationByEvent(eventId: string): Promise<RunnerDocument[]> {
        return this.runnerModel.find({
            eventId: new Types.ObjectId(eventId),
            latestCheckpoint: { $exists: true, $ne: null },
        }).sort({ latestCheckpoint: 1, elapsedTime: 1 }).limit(2000).lean().exec() as Promise<RunnerDocument[]>;
    }

    async getLatestParticipantByCheckpoint(
        eventId: string,
        checkpoint: string,
        gender?: string,
        ageGroup?: string,
    ): Promise<RunnerDocument[]> {
        const query: any = {
            eventId: new Types.ObjectId(eventId),
            latestCheckpoint: checkpoint,
        };
        if (gender) query.gender = gender;
        if (ageGroup) query.ageGroup = ageGroup;

        return this.runnerModel.find(query).sort({ elapsedTime: -1 }).limit(50).lean().exec() as Promise<RunnerDocument[]>;
    }

    async delete(id: string): Promise<void> {
        await this.runnerModel.findByIdAndDelete(id).exec();
    }

    async deleteByEvent(eventId: string): Promise<void> {
        await this.runnerModel.deleteMany({ eventId: new Types.ObjectId(eventId) }).exec();
    }

    async deleteAllParticipants(eventId: string): Promise<void> {
        await this.deleteByEvent(eventId);
    }

    async deleteNonFinishedBySource(eventIds: string[], sourceFile: string): Promise<number> {
        const result = await this.runnerModel.deleteMany({
            eventId: { $in: eventIds.map(id => new Types.ObjectId(id)) },
            status: { $nin: ['finished'] },
            sourceFile,
        }).exec();
        return result.deletedCount || 0;
    }

    async deleteAllBySource(eventIds: string[], sourceFile: string): Promise<number> {
        const result = await this.runnerModel.deleteMany({
            eventId: { $in: eventIds.map(id => new Types.ObjectId(id)) },
            sourceFile,
        }).exec();
        return result.deletedCount || 0;
    }

    /** Update runner status with optional checkpoint + note (admin live edit) */
    async updateStatus(
        runnerId: string,
        data: {
            status: string;
            statusCheckpoint?: string;
            statusNote?: string;
            changedBy?: string;
        },
    ): Promise<RunnerDocument | null> {
        const validStatuses = ['not_started', 'in_progress', 'finished', 'dnf', 'dns', 'dq'];
        if (!validStatuses.includes(data.status)) {
            throw new NotFoundException(`Invalid status: ${data.status}`);
        }
        const isManualStop = ['dnf', 'dns', 'dq'].includes(data.status);
        let targetStatus = data.status;
        // Lifting a DNF/DNS/DQ — to ANY other status, not just in_progress. Picking "Finish"
        // straight from an Auto DQ used to save isManualStatus=false, so the next sync's
        // Auto-DQ (no START) put the DQ back within seconds and the admin's edit was lost.
        let isRevertFromStopped = false;
        let current: { status?: string; statusNote?: string } | null = null;
        if (!isManualStop) {
            current = await this.runnerModel.findById(runnerId).select('status statusNote').lean().exec() as any;
            isRevertFromStopped = RunnersService.isStoppedStatus(current?.status);
        }
        // When reverting to in_progress, check if runner already has timing at FINISH checkpoint
        // If so, auto-promote to 'finished' (matching racetimingms_reference revertDNFToRunning logic)
        if (targetStatus === 'in_progress') {
            try {
                const runner = await this.runnerModel.findById(runnerId).lean().exec();
                if (runner) {
                    const TimingModel = this.runnerModel.db.model('TimingRecord');
                    const CheckpointModel = this.runnerModel.db.model('Checkpoint');
                    // Find FINISH-type checkpoints for this runner's campaign
                    const finishCps = await CheckpointModel.find({ type: 'finish' }).select('name').lean().exec();
                    const finishNames = finishCps.map((cp: any) => (cp.name || '').toUpperCase());
                    if (finishNames.length === 0) finishNames.push('FINISH');
                    // Check if runner has any timing record at a FINISH checkpoint
                    const finishTiming = await TimingModel.findOne({
                        eventId: runner.eventId,
                        bib: runner.bib,
                        checkpoint: { $regex: new RegExp(`^(${finishNames.join('|')})$`, 'i') },
                    }).lean().exec();
                    if (finishTiming) {
                        targetStatus = 'finished';
                    }
                }
            } catch { /* If check fails, fall back to in_progress */ }
        }
        const update: any = {
            status: targetStatus,
            statusChangedAt: new Date(),
            // isManualStatus = true for: DNF/DNS/DQ set by staff, OR revert from stopped status
            // (revert needs protection from cutoff scheduler re-marking them DNF/DNS)
            isManualStatus: isManualStop || isRevertFromStopped,
        };
        if (data.statusCheckpoint !== undefined) update.statusCheckpoint = data.statusCheckpoint;
        if (data.statusNote !== undefined) update.statusNote = data.statusNote;
        if (isRevertFromStopped && RunnersService.isLeftoverSystemNote(data.statusNote, current?.statusNote)) {
            update.statusNote = '';
        }
        if (data.changedBy) update.statusChangedBy = data.changedBy;
        // Clear manual status fields when reverting to running/not_started
        // (but keep them for 'finished' — admin uses statusCheckpoint='FINISH' to override
        //  a stale latestCheckpoint set by an earlier scan like CP4)
        if (!isManualStop && targetStatus !== 'finished') {
            update.statusCheckpoint = '';
            update.statusNote = '';
        }
        // When manually marking as finished, also push latestCheckpoint forward to the
        // FINISH checkpoint so the /event/[slug] STATUS column doesn't keep falling
        // back to splitDesc (e.g. 'CP4') from the last RaceTiger pass-time sync.
        if (targetStatus === 'finished') {
            try {
                const runner = await this.runnerModel.findById(runnerId).lean().exec();
                if (runner) {
                    const TimingModel = this.runnerModel.db.model('TimingRecord');
                    const finishTiming = await TimingModel.findOne({
                        eventId: (runner as any).eventId,
                        bib: (runner as any).bib,
                        checkpoint: { $regex: /^finish$/i },
                    }).select('checkpoint scanTime order splitNo splitDesc').sort({ order: -1 }).lean().exec() as any;
                    const finishName = (data.statusCheckpoint && data.statusCheckpoint.trim())
                        || finishTiming?.checkpoint
                        || 'FINISH';
                    update.latestCheckpoint = finishName;
                    update.splitDesc = finishName;
                    if (finishTiming?.order != null) update.splitNo = finishTiming.order;
                    if (finishTiming?.scanTime) update.finishTime = finishTiming.scanTime;
                }
            } catch { /* non-fatal */ }
        }
        const before = await this.runnerModel.findById(runnerId)
            .select('bib eventId firstName lastName firstNameTh lastNameTh category status statusNote statusCheckpoint')
            .lean().exec() as any;

        const updated = await this.runnerModel
            .findByIdAndUpdate(runnerId, { $set: update }, { new: true })
            .lean().exec() as RunnerDocument | null;

        if (updated && before) {
            const statusChanges = ['status', 'statusNote', 'statusCheckpoint']
                .filter(f => Object.prototype.hasOwnProperty.call(update, f))
                .map(f => ({
                    field: f,
                    oldValue: toLoggableValue(before[f], f),
                    newValue: toLoggableValue((update as any)[f], f),
                }))
                .filter(c => c.oldValue !== c.newValue);
            await this.writeEditLog(
                { ...before, _id: (updated as any)._id },
                statusChanges,
                data.changedBy,
                'status',
                data.statusNote || data.statusCheckpoint || '',
            );
        }

        return updated;
    }

    /** Bulk-update status for multiple runners (admin bulk action) */
    async bulkUpdateStatus(
        updates: Array<{
            id: string;
            status: string;
            statusCheckpoint?: string;
            statusNote?: string;
            changedBy?: string;
        }>,
    ): Promise<{ updated: number; errors: string[] }> {
        const validStatuses = ['not_started', 'in_progress', 'finished', 'dnf', 'dns', 'dq'];
        const result = { updated: 0, errors: [] as string[] };
        if (!updates || updates.length === 0) return result;

        // Pre-load runners to check current status and determine auto-promote logic
        const runnerIds = updates.map(u => new Types.ObjectId(u.id));
        const runners = await this.runnerModel.find({ _id: { $in: runnerIds } }).lean().exec();
        const runnerMap = new Map<string, any>();
        for (const r of runners) {
            runnerMap.set(String(r._id), r);
        }

        // Pre-load finish checkpoint names for auto-promote check
        let finishNames: string[] = ['FINISH'];
        try {
            const CheckpointModel = this.runnerModel.db.model('Checkpoint');
            const finishCps = await CheckpointModel.find({ type: 'finish' }).select('name').lean().exec();
            if (finishCps.length > 0) {
                finishNames = finishCps.map((cp: any) => (cp.name || '').toUpperCase());
            }
        } catch { /* fallback to ['FINISH'] */ }

        // Check which runners have finish timing (for auto-promote from in_progress
        // AND to push latestCheckpoint forward when manually marking 'finished').
        const TimingModel = this.runnerModel.db.model('TimingRecord');
        const runnersNeedingFinishCheck = updates.filter(u => u.status === 'in_progress' || u.status === 'finished');
        const finishBibs = new Set<string>();
        const finishTimingByBib = new Map<string, any>();
        if (runnersNeedingFinishCheck.length > 0) {
            const bibs = runnersNeedingFinishCheck
                .map(u => runnerMap.get(u.id)?.bib)
                .filter(Boolean);
            const eventIds = [...new Set(runnersNeedingFinishCheck
                .map(u => runnerMap.get(u.id)?.eventId)
                .filter(Boolean)
                .map((id: any) => new Types.ObjectId(String(id))))];
            if (bibs.length > 0 && eventIds.length > 0) {
                const finishTimings = await TimingModel.find({
                    eventId: { $in: eventIds },
                    bib: { $in: bibs },
                    checkpoint: { $regex: new RegExp(`^(${finishNames.join('|')})$`, 'i') },
                }).select('bib checkpoint scanTime order').sort({ order: -1 }).lean().exec();
                for (const ft of finishTimings) {
                    const bib = String((ft as any).bib);
                    finishBibs.add(bib);
                    if (!finishTimingByBib.has(bib)) finishTimingByBib.set(bib, ft);
                }
            }
        }

        const bulkOps: any[] = [];
        const auditEntries: Array<{
            runner: any;
            changes: { field: string; oldValue: string; newValue: string }[];
            changedBy?: string;
            source: 'bulk-status';
            note?: string;
        }> = [];
        for (const u of updates) {
            if (!validStatuses.includes(u.status)) {
                result.errors.push(`Invalid status "${u.status}" for runner ${u.id}`);
                continue;
            }

            const runner = runnerMap.get(u.id);
            if (!runner) {
                result.errors.push(`Runner not found: ${u.id}`);
                continue;
            }

            const curStatus = ((runner.status || '') as string).toLowerCase();
            const isManualStop = ['dnf', 'dns', 'dq'].includes(u.status);
            // Lifting a DNF/DNS/DQ to any other status (same rule as updateStatus).
            const isRevertFromStopped = !isManualStop && RunnersService.isStoppedStatus(curStatus);

            // Auto-promote to finished if runner has FINISH timing
            let targetStatus = u.status;
            if (u.status === 'in_progress' && runner.bib && finishBibs.has(String(runner.bib))) {
                targetStatus = 'finished';
            }

            const update: any = {
                status: targetStatus,
                statusChangedAt: new Date(),
                isManualStatus: isManualStop || isRevertFromStopped,
            };
            if (isManualStop) {
                if (u.statusCheckpoint !== undefined) update.statusCheckpoint = u.statusCheckpoint;
                if (u.statusNote !== undefined) update.statusNote = u.statusNote;
            } else if (targetStatus === 'finished') {
                // Keep statusCheckpoint/statusNote if provided; admin uses them to
                // override stale RaceTiger splitDesc on the /event/[slug] STATUS column.
                if (u.statusCheckpoint !== undefined) update.statusCheckpoint = u.statusCheckpoint;
                if (u.statusNote !== undefined) update.statusNote = u.statusNote;
                if (isRevertFromStopped && RunnersService.isLeftoverSystemNote(u.statusNote, runner.statusNote)) {
                    update.statusNote = '';
                }
            } else {
                update.statusCheckpoint = '';
                update.statusNote = '';
            }
            if (u.changedBy) update.statusChangedBy = u.changedBy;

            // For runners being marked 'finished' (manually or auto-promoted),
            // align latestCheckpoint/splitDesc with the FINISH timing record so the
            // /event/[slug] STATUS column doesn't fall back to a stale 'CP4'.
            if (targetStatus === 'finished') {
                const ft = runner?.bib ? finishTimingByBib.get(String(runner.bib)) : null;
                const finishName = (u.statusCheckpoint && u.statusCheckpoint.trim())
                    || ft?.checkpoint
                    || 'FINISH';
                update.latestCheckpoint = finishName;
                update.splitDesc = finishName;
                if (ft?.order != null) update.splitNo = ft.order;
                if (ft?.scanTime) update.finishTime = ft.scanTime;
            }

            bulkOps.push({
                updateOne: {
                    filter: { _id: new Types.ObjectId(u.id) },
                    update: { $set: update },
                },
            });

            const statusChanges = ['status', 'statusNote', 'statusCheckpoint']
                .filter(f => Object.prototype.hasOwnProperty.call(update, f))
                .map(f => ({
                    field: f,
                    oldValue: toLoggableValue(runner[f], f),
                    newValue: toLoggableValue(update[f], f),
                }))
                .filter(c => c.oldValue !== c.newValue);
            if (statusChanges.length > 0) {
                auditEntries.push({
                    runner,
                    changes: statusChanges,
                    changedBy: u.changedBy,
                    source: 'bulk-status',
                    note: u.statusNote || u.statusCheckpoint || '',
                });
            }
        }

        if (bulkOps.length > 0) {
            const res = await this.runnerModel.bulkWrite(bulkOps, { ordered: false });
            result.updated = res.modifiedCount || 0;
            await this.writeEditLogsBulk(auditEntries);
        }

        return result;
    }

    /** Save photo (base64 data URI) to runner */
    async updatePhoto(runnerId: string, photoUrl: string): Promise<RunnerDocument | null> {
        return this.runnerModel.findByIdAndUpdate(
            runnerId,
            { $set: { photoUrl } },
            { new: true },
        ).lean().exec() as Promise<RunnerDocument | null>;
    }
}
