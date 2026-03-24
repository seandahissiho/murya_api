import type {AnalyticsAuthMode} from "./auth";

export const RESERVED_EVENT_PREFIXES = ["ui_", "srv_", "job_"] as const;

export const ServerEventName = {
    userRegistered: "srv_user_registered",
    userSignedIn: "srv_user_signed_in",
    userProfileUpdated: "srv_user_profile_updated",
    currentJobSet: "srv_current_job_set",
    jobFamilySet: "srv_job_family_set",
    jobFamilySelectionUpdated: "srv_job_family_selection_updated",
    quizCompleted: "srv_quiz_completed",
    resourceCollected: "srv_resource_collected",
    resourceMarkedRead: "srv_resource_marked_read",
    resourceLiked: "srv_resource_liked",
    resourceGenerationRequested: "srv_resource_generation_requested",
    rewardPurchaseCompleted: "srv_reward_purchase_completed",
} as const;

export const JobEventName = {
    mciGenerationCompleted: "job_mci_generation_completed",
    mciGenerationFailed: "job_mci_generation_failed",
    articleGeneratedInline: "job_article_generated_inline",
} as const;

export type ServerEventName = (typeof ServerEventName)[keyof typeof ServerEventName];
export type JobEventName = (typeof JobEventName)[keyof typeof JobEventName];

export type AnalyticsEventProps = Partial<{
    app_version: string | null;
    article_enqueue_status: string | null;
    auth_mode: AnalyticsAuthMode;
    company_ids: string[];
    env: string;
    error_code: string | null;
    error_message: string | null;
    is_admin: boolean;
    is_temp_account: boolean;
    job_family_id: string | null;
    job_id: string | null;
    job_type: string;
    lang: string | null;
    platform: string;
    quiz_id: string | null;
    quiz_type: string | null;
    request_id: string | null;
    resource_id: string | null;
    reward_id: string | null;
    route: string;
    scope: string | null;
    screen_name: string;
    selected_job_ids: string[];
    status: string | null;
    user_id: string;
    user_job_id: string | null;
}>;
