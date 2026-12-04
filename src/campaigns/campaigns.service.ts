import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Campaign, CampaignDocument } from './campaign.schema';
import { User, UserDocument } from '../users/user.schema';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { v4 as uuidv4 } from 'uuid';

export interface PagingData {
    page: number;
    limit: number;
    search?: string;
}

export interface CampaignFilter {
    type?: string;
    user?: string;
    role?: string;
    status?: string;
}

/** /admin/display columns a newly created campaign starts with — same as the
 *  /event default list, but with "awards" (Award Builder) instead of "award" (old). */
const NEW_CAMPAIGN_DISPLAY_COLUMNS = ['genRank', 'catRank', 'awards', 'sex', 'gunTime', 'netTime', 'distFromStart', 'nextStation'];

@Injectable()
export class CampaignsService {
    constructor(
        @InjectModel(Campaign.name) private campaignModel: Model<CampaignDocument>,
        @InjectModel(User.name) private userModel: Model<UserDocument>,
    ) { }

    private slugify(value: string): string {
        const normalized = (value || '')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9ก-๙]+/g, '-')
            .replace(/^-+|-+$/g, '');

        return normalized || 'event';
    }

    private async generateUniqueSlug(source: string, excludeId?: string): Promise<string> {
        const base = this.slugify(source);
        let candidate = base;
        let suffix = 2;

        while (true) {
            const query: any = { slug: candidate };
            if (excludeId) query._id = { $ne: excludeId };

            const exists = await this.campaignModel.exists(query);
            if (!exists) return candidate;

            candidate = `${base}-${suffix}`;
            suffix += 1;
        }
    }

    private async backfillMissingSlugs(): Promise<void> {
        const missing = await this.campaignModel
            .find({ $or: [{ slug: { $exists: false } }, { slug: '' }, { slug: null }] })
            .select('_id name')
            .exec();

        for (const campaign of missing) {
            const slug = await this.generateUniqueSlug(campaign.name || String(campaign._id), String(campaign._id));
            await this.campaignModel.updateOne({ _id: campaign._id }, { $set: { slug } }).exec();
        }
    }

    async create(createCampaignDto: CreateCampaignDto): Promise<CampaignDocument> {
        const slugSource = createCampaignDto.slug || createCampaignDto.name;
        const slug = await this.generateUniqueSlug(slugSource);
        const providedToken = createCampaignDto.rfidToken?.trim();
        const providedRaceId = createCampaignDto.raceId?.trim();

        // New events start on the Award Builder's "Awards" column instead of the
        // older "Award" one. Saved explicitly so events created before this change
        // (displayColumns = []) keep their old default on /event.
        const displayColumns = Array.isArray(createCampaignDto.displayColumns) && createCampaignDto.displayColumns.length > 0
            ? createCampaignDto.displayColumns
            : NEW_CAMPAIGN_DISPLAY_COLUMNS;

        const campaign = new this.campaignModel({
            ...createCampaignDto,
            displayColumns,
            slug,
            uuid: uuidv4(),
            rfidToken: providedToken || uuidv4(),
            raceId: providedRaceId || undefined,
        });
        return campaign.save();
    }

    async findAll(paging?: PagingData): Promise<{ data: CampaignDocument[]; total: number }> {

        const page = paging?.page || 1;
        const limit = paging?.limit || 20;
        const skip = (page - 1) * limit;

        const query: any = {};
        if (paging?.search) {
            query.$or = [
                { name: { $regex: paging.search, $options: 'i' } },
            ];
        }

        const [data, total] = await Promise.all([
            this.campaignModel.find(query).select('-pictureUrl -eslipCustomHtml -certBackgroundImage -chipBanner -chipBgUrl -scanningBgImage -eslipV2Layout -bibCheck2Layout -finishTimeLayout').sort({ eventDate: -1 }).skip(skip).limit(limit).lean().exec(),
            this.campaignModel.countDocuments(query).exec(),
        ]);

        return { data: data as CampaignDocument[], total };
    }

    /**
     * Find campaign by ID - handles MongoDB ObjectId, UUID and slug formats
     */
    async findById(id: string): Promise<CampaignDocument> {
        const isObjectId = /^[0-9a-fA-F]{24}$/.test(id);

        // Single query with $or — replaces 3 sequential queries
        const orConditions: any[] = [{ uuid: id }, { slug: id }];
        if (isObjectId) orConditions.unshift({ _id: id });

        const campaign = await this.campaignModel
            .findOne({ $or: orConditions })
            .lean()
            .exec() as CampaignDocument | null;

        if (!campaign) {
            throw new NotFoundException('Campaign not found');
        }

        // Backfill slug lazily if missing (rare — only old records without slug)
        if (!campaign.slug) {
            const slug = await this.generateUniqueSlug(campaign.name || String(campaign._id), String(campaign._id));
            await this.campaignModel.updateOne({ _id: campaign._id }, { $set: { slug } }).exec();
            (campaign as any).slug = slug;
        }

        return campaign;
    }

    async findByUuid(uuid: string): Promise<CampaignDocument> {
        const campaign = await this.campaignModel.findOne({ uuid }).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    async findByDate(filter: CampaignFilter, paging?: PagingData): Promise<{ data: CampaignDocument[]; total: number }> {

        const page = paging?.page || 1;
        const limit = paging?.limit || 20;
        const skip = (page - 1) * limit;

        const query: any = {};

        if (filter.type === 'upcoming') {
            query.eventDate = { $gte: new Date() };
        } else if (filter.type === 'past') {
            query.eventDate = { $lt: new Date() };
        }

        if (filter.status) {
            query.status = filter.status;
        }

        if (paging?.search) {
            query.$or = [
                { name: { $regex: paging.search, $options: 'i' } },
                { location: { $regex: paging.search, $options: 'i' } },
            ];
        }

        const [data, total] = await Promise.all([
            this.campaignModel.find(query).select('-pictureUrl -eslipCustomHtml -certBackgroundImage -chipBanner -chipBgUrl -scanningBgImage -eslipV2Layout -bibCheck2Layout -finishTimeLayout').sort({ eventDate: -1 }).skip(skip).limit(limit).lean().exec(),
            this.campaignModel.countDocuments(query).exec(),
        ]);

        return { data: data as CampaignDocument[], total };
    }

    async update(id: string, updateData: Partial<CreateCampaignDto>): Promise<CampaignDocument> {
        const nextData = { ...updateData };
        if (updateData.slug || updateData.name) {
            nextData.slug = await this.generateUniqueSlug(updateData.slug || updateData.name || 'event', id);
        }
        if (typeof updateData.rfidToken === 'string') {
            const token = updateData.rfidToken.trim();
            nextData.rfidToken = token || undefined;
        }
        if (typeof updateData.raceId === 'string') {
            const raceId = updateData.raceId.trim();
            nextData.raceId = raceId || undefined;
        }

        const campaign = await this.campaignModel.findByIdAndUpdate(id, nextData, { new: true }).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    /** Get the single global featured campaign (fallback / public shortcut). */
    async findFeatured(): Promise<CampaignDocument | null> {
        return this.campaignModel.findOne({ isFeatured: true }).lean().exec() as Promise<CampaignDocument | null>;
    }

    /**
     * Resolve the campaign a specific user is working on: their own selected campaign
     * if set and still exists, otherwise the global featured campaign. This keeps each
     * admin account's "current work" independent — switching in one account never
     * changes what another account sees.
     */
    async findFeaturedForUser(userUuid?: string): Promise<CampaignDocument | null> {
        if (userUuid) {
            const user = await this.userModel.findOne({ uuid: userUuid }).select('selectedCampaignId').lean().exec() as { selectedCampaignId?: string } | null;
            const selected = user?.selectedCampaignId;
            if (selected && Types.ObjectId.isValid(selected)) {
                const campaign = await this.campaignModel.findById(selected).lean().exec() as CampaignDocument | null;
                if (campaign) return campaign;
                // Selected campaign was deleted → fall through to the global featured.
            }
        }
        return this.findFeatured();
    }

    /** Set (or clear) the campaign a user is working on. Does not touch the global featured. */
    async setUserSelectedCampaign(userUuid: string, campaignId: string | null): Promise<void> {
        await this.userModel.updateOne(
            { uuid: userUuid },
            { $set: { selectedCampaignId: campaignId || '' } },
        ).exec();
    }

    /** Set one campaign as featured; all others are unset. Only one can be featured. */
    async setFeatured(id: string): Promise<CampaignDocument> {
        await this.campaignModel.updateMany({}, { isFeatured: false }).exec();
        const campaign = await this.campaignModel.findByIdAndUpdate(id, { isFeatured: true }, { new: true }).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    /** Unset featured from a campaign (e.g. toggle off) */
    async unsetFeatured(id: string): Promise<CampaignDocument> {
        const campaign = await this.campaignModel.findByIdAndUpdate(id, { isFeatured: false }, { new: true }).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    async updateStatus(id: string, status: string): Promise<CampaignDocument> {
        const campaign = await this.campaignModel.findByIdAndUpdate(
            id,
            { status, isDraft: status === 'draft' },
            { new: true }
        ).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    async updateByUuid(uuid: string, updateData: Partial<CreateCampaignDto>): Promise<CampaignDocument> {
        const existing = await this.campaignModel.findOne({ uuid }).exec();
        if (!existing) throw new NotFoundException('Campaign not found');

        const nextData = { ...updateData };
        if (updateData.slug || updateData.name) {
            nextData.slug = await this.generateUniqueSlug(updateData.slug || updateData.name || 'event', String(existing._id));
        }
        if (typeof updateData.rfidToken === 'string') {
            const token = updateData.rfidToken.trim();
            nextData.rfidToken = token || undefined;
        }
        if (typeof updateData.raceId === 'string') {
            const raceId = updateData.raceId.trim();
            nextData.raceId = raceId || undefined;
        }

        const campaign = await this.campaignModel.findOneAndUpdate({ uuid }, nextData, { new: true }).exec();
        if (!campaign) throw new NotFoundException('Campaign not found');
        return campaign;
    }

    async delete(id: string): Promise<void> {
        const result = await this.campaignModel.findByIdAndDelete(id).exec();
        if (!result) throw new NotFoundException('Campaign not found');
    }

    async getDetailById(id: string): Promise<any> {
        const campaign = await this.findById(id);
        // In a real implementation, this would also fetch related events, checkpoints, etc.
        return {
            ...campaign.toObject(),
            eventTotal: 0, // Will be populated by events module
        };
    }

    /**
     * Lists campaigns whose admins have saved a certificate template
     * (`certLayout` non-empty). One row per campaign — saving a layout multiple
     * times overwrites the same document, so dedup is implicit at the data level.
     * Strips the heavy base64 background; the consumer fetches full data via
     * `findById(..., full=true)` when applying a template.
     */
    async findCertTemplates(): Promise<Array<{
        _id: unknown;
        name?: string;
        nameTh?: string;
        nameEn?: string;
        eventDate?: Date;
        certPaperSize?: string;
        certBgColor?: string;
        certBgOpacity?: number;
        elementCount: number;
        updatedAt?: Date;
    }>> {
        type Row = {
            _id: unknown;
            name?: string;
            nameTh?: string;
            nameEn?: string;
            eventDate?: Date;
            certPaperSize?: string;
            certBgColor?: string;
            certBgOpacity?: number;
            certLayout?: unknown[];
            updatedAt?: Date;
        };
        const rows = (await this.campaignModel
            .find({ certLayout: { $exists: true, $ne: [] } })
            .select('_id name nameTh nameEn eventDate certPaperSize certBgColor certBgOpacity certLayout updatedAt')
            .sort({ updatedAt: -1, eventDate: -1 })
            .lean()
            .exec()) as unknown as Row[];
        return rows.map(r => ({
            _id: r._id,
            name: r.name,
            nameTh: r.nameTh,
            nameEn: r.nameEn,
            eventDate: r.eventDate,
            certPaperSize: r.certPaperSize,
            certBgColor: r.certBgColor,
            certBgOpacity: r.certBgOpacity,
            elementCount: Array.isArray(r.certLayout) ? r.certLayout.length : 0,
            updatedAt: r.updatedAt,
        }));
    }
}
