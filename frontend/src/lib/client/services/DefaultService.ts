/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { ActivityDetails } from '../models/ActivityDetails';
import type { ActivityEntry } from '../models/ActivityEntry';
import type { AgentTokenEntry } from '../models/AgentTokenEntry';
import type { AgentTokens } from '../models/AgentTokens';
import type { Answering } from '../models/Answering';
import type { Asked } from '../models/Asked';
import type { Asking } from '../models/Asking';
import type { CallAvailable } from '../models/CallAvailable';
import type { CallToken } from '../models/CallToken';
import type { Clearing } from '../models/Clearing';
import type { CollaborationToken } from '../models/CollaborationToken';
import type { ConnectContext } from '../models/ConnectContext';
import type { Create } from '../models/Create';
import type { Delete } from '../models/Delete';
import type { DesmosAvailable } from '../models/DesmosAvailable';
import type { Execute } from '../models/Execute';
import type { Executions } from '../models/Executions';
import type { GuestLinkLanding } from '../models/GuestLinkLanding';
import type { GuestLinkSecret } from '../models/GuestLinkSecret';
import type { GuestLinkStanding } from '../models/GuestLinkStanding';
import type { GuestLinkWorkspace } from '../models/GuestLinkWorkspace';
import type { History } from '../models/History';
import type { InitializeRequest } from '../models/InitializeRequest';
import type { InitializeResponse } from '../models/InitializeResponse';
import type { IssueAgentToken } from '../models/IssueAgentToken';
import type { IssuedAgentToken } from '../models/IssuedAgentToken';
import type { LoginProviders } from '../models/LoginProviders';
import type { LtiOverview } from '../models/LtiOverview';
import type { LtiPlatformEntry } from '../models/LtiPlatformEntry';
import type { Move } from '../models/Move';
import type { Placed } from '../models/Placed';
import type { PlacementRequest } from '../models/PlacementRequest';
import type { ReconstructionRequest } from '../models/ReconstructionRequest';
import type { ReconstructionResponse } from '../models/ReconstructionResponse';
import type { Release } from '../models/Release';
import type { Rename } from '../models/Rename';
import type { Reparent } from '../models/Reparent';
import type { RevokeAgentToken } from '../models/RevokeAgentToken';
import type { RoomRead } from '../models/RoomRead';
import type { RoomsChanged } from '../models/RoomsChanged';
import type { RoomSent } from '../models/RoomSent';
import type { RoomStanding } from '../models/RoomStanding';
import type { RoomStored } from '../models/RoomStored';
import type { RoomsWatched } from '../models/RoomsWatched';
import type { routes__activity__GetAllActivities__Response } from '../models/routes__activity__GetAllActivities__Response';
import type { routes__admin__activity__ActivityBlock__Request } from '../models/routes__admin__activity__ActivityBlock__Request';
import type { routes__admin__activity__AssociateActivity__Request } from '../models/routes__admin__activity__AssociateActivity__Request';
import type { routes__admin__activity__BatchActivityBlock__Request } from '../models/routes__admin__activity__BatchActivityBlock__Request';
import type { routes__admin__activity__CloneActivity__Request } from '../models/routes__admin__activity__CloneActivity__Request';
import type { routes__admin__activity__CloneActivity__Response } from '../models/routes__admin__activity__CloneActivity__Response';
import type { routes__admin__activity__CreateActivity__Request } from '../models/routes__admin__activity__CreateActivity__Request';
import type { routes__admin__activity__CreateActivity__Response } from '../models/routes__admin__activity__CreateActivity__Response';
import type { routes__admin__activity__PreviewInstructions__Request } from '../models/routes__admin__activity__PreviewInstructions__Request';
import type { routes__admin__activity__PreviewInstructions__Response } from '../models/routes__admin__activity__PreviewInstructions__Response';
import type { routes__admin__activity__SetRelease__Request } from '../models/routes__admin__activity__SetRelease__Request';
import type { routes__admin__activity__UpdateActivity__Request } from '../models/routes__admin__activity__UpdateActivity__Request';
import type { routes__admin__auth__AdminCheck__Response } from '../models/routes__admin__auth__AdminCheck__Response';
import type { routes__admin__course__CreateCourse__Request } from '../models/routes__admin__course__CreateCourse__Request';
import type { routes__admin__course__CreateCourse__Response } from '../models/routes__admin__course__CreateCourse__Response';
import type { routes__admin__course__ListCourses__Response } from '../models/routes__admin__course__ListCourses__Response';
import type { routes__admin__course__SetCourseTutorConfig__Request } from '../models/routes__admin__course__SetCourseTutorConfig__Request';
import type { routes__admin__file_system__SetStarterFiles__Entry } from '../models/routes__admin__file_system__SetStarterFiles__Entry';
import type { routes__admin__file_system__SetStarterFiles__Request } from '../models/routes__admin__file_system__SetStarterFiles__Request';
import type { routes__admin__file_system__SetStarterFiles__Response } from '../models/routes__admin__file_system__SetStarterFiles__Response';
import type { routes__admin__user__CreateUser__Request } from '../models/routes__admin__user__CreateUser__Request';
import type { routes__admin__user__CreateUser__Response } from '../models/routes__admin__user__CreateUser__Response';
import type { routes__admin__user__DropUser__Request } from '../models/routes__admin__user__DropUser__Request';
import type { routes__admin__user__EnrollUser__Request } from '../models/routes__admin__user__EnrollUser__Request';
import type { routes__admin__user__EnrollUser__Response } from '../models/routes__admin__user__EnrollUser__Response';
import type { routes__auth__AccessToken__Response } from '../models/routes__auth__AccessToken__Response';
import type { routes__user__UserInfo__Response } from '../models/routes__user__UserInfo__Response';
import type { routes__workspace__endpoints__CreateWorkspace__Request } from '../models/routes__workspace__endpoints__CreateWorkspace__Request';
import type { routes__workspace__endpoints__CreateWorkspace__Response } from '../models/routes__workspace__endpoints__CreateWorkspace__Response';
import type { routes__workspace__endpoints__DefaultWorkspaceForActivity__Response } from '../models/routes__workspace__endpoints__DefaultWorkspaceForActivity__Response';
import type { routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response } from '../models/routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response';
import type { routes__workspace__endpoints__GetWorkspace__Response } from '../models/routes__workspace__endpoints__GetWorkspace__Response';
import type { routes__workspace__endpoints__SetWorkspaceReadonly__Request } from '../models/routes__workspace__endpoints__SetWorkspaceReadonly__Request';
import type { routes__workspace__endpoints__ShareWorkspace__Request } from '../models/routes__workspace__endpoints__ShareWorkspace__Request';
import type { routes__workspace__endpoints__Subscribed__Response } from '../models/routes__workspace__endpoints__Subscribed__Response';
import type { routes__workspace__endpoints__SubscribeToWorkspace__Request } from '../models/routes__workspace__endpoints__SubscribeToWorkspace__Request';
import type { routes__workspace__endpoints__SubscribeToWorkspace__Response } from '../models/routes__workspace__endpoints__SubscribeToWorkspace__Response';
import type { routes__workspace__files__OpenFiles__Response } from '../models/routes__workspace__files__OpenFiles__Response';
import type { SetConfigRequest } from '../models/SetConfigRequest';
import type { Snapshot } from '../models/Snapshot';
import type { SnapshotTaken } from '../models/SnapshotTaken';
import type { StrandedDrafts } from '../models/StrandedDrafts';
import type { StreamEvent } from '../models/StreamEvent';
import type { ToolAnswer } from '../models/ToolAnswer';
import type { Transcript } from '../models/Transcript';
import type { TutorConfig } from '../models/TutorConfig';
import type { WatchedState } from '../models/WatchedState';
import type { WorkspaceConfig } from '../models/WorkspaceConfig';
import type { Write } from '../models/Write';
import type { CancelablePromise } from '../core/CancelablePromise';
import { OpenAPI } from '../core/OpenAPI';
import { request as __request } from '../core/request';
export class DefaultService {
    /**
     * Get Access Token
     * A new access token for the browser's refresh cookie, and the cookie
     * renewed for another week.
     *
     * 401 with no cookie, an expired or unreadable one, or one a logout has
     * ended (the reason is logged: see `routes/__tests__/auth.py`).
     * @returns routes__auth__AccessToken__Response Successful Response
     * @throws ApiError
     */
    public static authToken({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__auth__AccessToken__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/access_token',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Login Oidc
     * Begin signing in with the deployment's own OpenID Connect provider.
     *
     * `route` (base64url) is where to land afterwards. 404 unless the provider
     * is configured.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static loginOidcLoginOidcGet({
        route,
        autoconnect,
    }: {
        route: (string | null),
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/oidc',
            query: {
                'route': route,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Oidc Callback
     * Where the OpenID Connect provider sends the browser back: sets the
     * refresh cookie and redirects on.
     *
     * The id token is checked against the provider's published keys, issuer
     * and this client. 400 for a state that is not this browser's, or an email
     * with no account here. See `routes/__tests__/oidc.py`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static oidcCallbackLoginOidcCallbackGet({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/oidc/callback',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Login Microsoft
     * Begin signing in with Microsoft. `route` (base64url) is where to land
     * afterwards. 404 unless `MICROSOFT_CLIENT_ID` and `MICROSOFT_TENANT_ID`
     * are set.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static loginMicrosoftLoginMicrosoftGet({
        route,
        autoconnect,
    }: {
        route: (string | null),
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/microsoft',
            query: {
                'route': route,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Microsoft Callback
     * Where Microsoft sends the browser back: sets the refresh cookie and
     * redirects on. 400 for a state that is not this browser's, or an email
     * with no account here.
     *
     * The ID token must be RS256, signed by one of Microsoft's keys, for this
     * client, and issued by the configured tenant (`microsoft_tenant`); anything
     * else is refused, whatever the token's own header says. See
     * `routes/__tests__/microsoft.py`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static microsoftCallbackLoginMicrosoftCallbackGet({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/microsoft/callback',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Login Github
     * Begin signing in with GitHub. `route` (base64url) is where to land
     * afterwards. 404 unless `GITHUB_CLIENT_ID` is set.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static loginGithubLoginGithubGet({
        route,
        autoconnect,
    }: {
        route: (string | null),
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/github',
            query: {
                'route': route,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Github Callback
     * Where GitHub sends the browser back: sets the refresh cookie and
     * redirects on. The account is the one with the user's primary email on
     * GitHub, and only once GitHub has verified it: an address anybody may add
     * to their GitHub account unverified names nobody here. 400 for a state
     * that is not this browser's, no verified primary email, or an email with
     * no account here. See `routes/__tests__/github.py`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static githubCallbackLoginGithubCallbackGet({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/github/callback',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Logout
     * End every session of this user's, on every device.
     *
     * Their refresh tokens stop working at once; access tokens already handed
     * out last until they expire. An agent's session is refused: it is signed
     * in as somebody, and this would sign that person out everywhere.
     *
     * A GUEST also gives up the workspaces their guest links let them into:
     * nothing can sign them back in, so the place each link gave them
     * (`routes/workspace/guest_links.MOST_GUESTS`) is freed for somebody else.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static authLogout({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/login/logout',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Login Providers
     * The sign-in buttons to show: only the providers that have credentials,
     * and in development the form that signs in as anybody.
     * @returns LoginProviders Successful Response
     * @throws ApiError
     */
    public static authProviders(): CancelablePromise<LoginProviders> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/login/providers',
        });
    }
    /**
     * Agent Login
     * Sign in as the account `X-Agent-Email` names, with the agent token in
     * `Authorization: Agent <token>`. Answers an access token, and leaves no
     * refresh cookie.
     *
     * 404 unless the deployment sets `AGENT_LOGIN=1`. Every refusal is the same
     * 401; the log says which it was. See the module's docstring.
     * @returns routes__auth__AccessToken__Response Successful Response
     * @throws ApiError
     */
    public static authAgent({
        autoconnect,
        authorization,
        xAgentEmail,
    }: {
        autoconnect?: any,
        authorization?: (string | null),
        xAgentEmail?: (string | null),
    }): CancelablePromise<routes__auth__AccessToken__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/login/agent',
            headers: {
                'authorization': authorization,
                'x-agent-email': xAgentEmail,
            },
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                401: `Refused: the token, or the email, or both.`,
                404: `This deployment doesn't allow agents to sign in.`,
                422: `Validation Error`,
            },
        });
    }
    /**
     * Check Admin
     * 403 unless the admin page has something for this user.
     * @returns routes__admin__auth__AdminCheck__Response Successful Response
     * @throws ApiError
     */
    public static adminCheck({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__admin__auth__AdminCheck__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/check',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Encode Id
     * From the UUID equivalent string to its base58 representation
     * @returns string Successful Response
     * @throws ApiError
     */
    public static adminEncode({
        uuid,
        autoconnect,
    }: {
        uuid: string,
        autoconnect?: any,
    }): CancelablePromise<string> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/encode',
            query: {
                'uuid': uuid,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Decode Id
     * From base58, to the UUID equivalent string
     * @returns string Successful Response
     * @throws ApiError
     */
    public static adminDecode({
        encoded,
        autoconnect,
    }: {
        encoded: string,
        autoconnect?: any,
    }): CancelablePromise<string> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/decode',
            query: {
                'encoded': encoded,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Create Course
     * A course of this name, made unless there is one. Platform admins only.
     * @returns routes__admin__course__CreateCourse__Response Successful Response
     * @throws ApiError
     */
    public static createCourse({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__course__CreateCourse__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__course__CreateCourse__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/course/create',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * List Courses
     * Every course for a platform admin; for anybody else, the courses they
     * staff.
     * @returns routes__admin__course__ListCourses__Response Successful Response
     * @throws ApiError
     */
    public static coursesList({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__admin__course__ListCourses__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/course/list',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Course Tutor Config Schema
     * `TutorConfig`'s JSON schema, with the models this server offers as the
     * model's choices: what the admin page draws a course's tutor settings
     * form from. Asks for no sign-in.
     *
     * Titled and described for the staff who read the form, not with the
     * class's docstring, which is written for whoever reads the code.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static courseTutorConfigSchema(): CancelablePromise<Record<string, any>> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/course/tutor-config/schema',
        });
    }
    /**
     * Get Course Tutor Config
     * How the tutor behaves across a course (`TutorConfig`): nothing set,
     * when the course has set nothing. 403 unless the caller administers the
     * course; 404 if there is no such course.
     * @returns TutorConfig Successful Response
     * @throws ApiError
     */
    public static courseTutorConfigGet({
        courseId,
        autoconnect,
    }: {
        courseId: string,
        autoconnect?: any,
    }): CancelablePromise<TutorConfig> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/course/tutor-config',
            query: {
                'course_id': courseId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Set Course Tutor Config
     * Replace how the tutor behaves across a course, by writing it into the
     * course's settings file (`routes.settings_files.edit`), and answer it as
     * stored. Each activity's own settings hold over these
     * (`routes/tutor_settings.py`). 403 unless the caller administers the
     * course; 404 if there is none; 422 for a model the server does not offer.
     * @returns TutorConfig Successful Response
     * @throws ApiError
     */
    public static courseTutorConfigSet({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__course__SetCourseTutorConfig__Request,
        autoconnect?: any,
    }): CancelablePromise<TutorConfig> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/course/tutor-config',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activities For Course
     * A course's activities, every one marked available, whatever its
     * release.
     * @returns ActivityEntry Successful Response
     * @throws ApiError
     */
    public static activitiesForCourse({
        courseIdStr,
        autoconnect,
    }: {
        courseIdStr: string,
        autoconnect?: any,
    }): CancelablePromise<Array<ActivityEntry>> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/for_course',
            query: {
                'course_id_str': courseIdStr,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Create Activity
     * A new activity in a course, released when `release_local` says, with
     * a slug made from its name (see `assign_slug`). 422 for a release that
     * can't be read (see the top of this module).
     * @returns routes__admin__activity__CreateActivity__Response Successful Response
     * @throws ApiError
     */
    public static activityCreate({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__CreateActivity__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__activity__CreateActivity__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/create',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Clone Activity
     * A new activity with a copy of the original's files (`/activity`,
     * starter files and instructions included), the original's settings as
     * they are in effect, and a name, release and slug of its own. Students'
     * work, access blocks and associations stay with the original: they belong
     * to the people and the activities of its own run.
     *
     * Course staff may copy an activity of a course they staff into a course
     * they staff (the same one, or another); a platform admin, any into any.
     * @returns routes__admin__activity__CloneActivity__Response Successful Response
     * @throws ApiError
     */
    public static activityClone({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__CloneActivity__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__activity__CloneActivity__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/clone',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Associate Activity
     * Show one activity's work beside another's. Associating twice is
     * harmless. The caller must administer both activities' courses.
     * Answers `AssociateActivity.Response`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activityAssociate({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__AssociateActivity__Request,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/associate',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Associations
     * The activities whose work is shown beside this one's. Answers
     * `GetActivityAssociations.Response`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activityAssociations({
        activityIdStr,
        autoconnect,
    }: {
        activityIdStr: string,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/activity/associations',
            query: {
                'activity_id_str': activityIdStr,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Workspace Config Schema
     * `WorkspaceConfig`'s JSON schema, which the admin page draws its form
     * from, with the models this server offers as the tutor's model's choices.
     * Asks for no sign-in.
     *
     * Titled and described for the staff who read the form, not with the
     * class's docstring, which is written for whoever reads the code.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static workspaceConfigSchema(): CancelablePromise<Record<string, any>> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/workspace/config/schema',
        });
    }
    /**
     * Get Workspace Config
     * An activity's settings, or the defaults when none are set.
     * @returns WorkspaceConfig Successful Response
     * @throws ApiError
     */
    public static workspaceConfigGet({
        activityId,
        autoconnect,
    }: {
        activityId: string,
        autoconnect?: any,
    }): CancelablePromise<WorkspaceConfig> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/workspace/config',
            query: {
                'activity_id': activityId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Set Workspace Config
     * Replace an activity's workspace settings, by writing them into its
     * settings file, and answer them as stored. 404 if there is no such
     * activity; 422 for a model the server doesn't offer, or a change the
     * file refuses (see the top of this module).
     *
     * Turning `guest_links` off revokes every guest link in the activity, in
     * the same transaction as the rest, so turning it on again later brings
     * none of them back (`routes/workspace/guest_links.revoke_in_activity`).
     * @returns WorkspaceConfig Successful Response
     * @throws ApiError
     */
    public static workspaceConfigSet({
        requestBody,
        autoconnect,
    }: {
        requestBody: SetConfigRequest,
        autoconnect?: any,
    }): CancelablePromise<WorkspaceConfig> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/workspace/config',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Preview Instructions
     * How the tutor is told to teach in an activity (or across a course,
     * where no activity says otherwise): what `llms/tutor/briefing.teaching`
     * makes of the list, for the settings editor to show beside it. 422 unless
     * exactly one of `activity_id` and `course_id` is given; 404 for an
     * activity there isn't.
     * @returns routes__admin__activity__PreviewInstructions__Response Successful Response
     * @throws ApiError
     */
    public static tutorInstructionsPreview({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__PreviewInstructions__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__activity__PreviewInstructions__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/tutor/instructions/preview',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Add Activity Block
     * Hide an activity from one role in its course, or from one user; or
     * lift such a block. Hiding is from the list `/activity/all` gives.
     * 422 for a role block that names no course role.
     *
     * Nothing makes a block unique: adding one twice stores two, and lifting
     * it then fails (500). Lifting one that isn't there does nothing.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activityBlockAdd({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__ActivityBlock__Request,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/block',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activity Details To Update
     * An activity's name, peer-to-peer setting and release, to edit. 404 if
     * there is no such activity.
     * @returns ActivityDetails Successful Response
     * @throws ApiError
     */
    public static activityUpdateGet({
        activityIdStr,
        autoconnect,
    }: {
        activityIdStr: string,
        autoconnect?: any,
    }): CancelablePromise<ActivityDetails> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/activity/update',
            query: {
                'activity_id_str': activityIdStr,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Update Activity
     * Replace an activity's name, peer-to-peer setting and release, by
     * writing them into its settings file, and answer them as stored. Its slug
     * stays. 404 if there is no such activity; 422 for a release that can't be
     * read, or a name another activity in the course has.
     * @returns ActivityDetails Successful Response
     * @throws ApiError
     */
    public static activityUpdate({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__UpdateActivity__Request,
        autoconnect?: any,
    }): CancelablePromise<ActivityDetails> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/update',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Set Activity Release
     * Set when an activity opens to students, and nothing else about it,
     * by writing it into its settings file, and answer it as stored. 404 if
     * there is no such activity; 422 for a release that can't be read.
     * @returns Release Successful Response
     * @throws ApiError
     */
    public static activityReleaseSet({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__SetRelease__Request,
        autoconnect?: any,
    }): CancelablePromise<Release> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/release',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Preview Release
     * The release `release_local` in `time_zone` would store, stored
     * nowhere: what the admin panels show under the fields as they are
     * filled in, so that the browser does no time-zone arithmetic. 422 as
     * the routes that store one would.
     * @returns Release Successful Response
     * @throws ApiError
     */
    public static releasePreview({
        releaseLocal,
        timeZone,
        autoconnect,
    }: {
        releaseLocal: string,
        timeZone: string,
        autoconnect?: any,
    }): CancelablePromise<Release> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/release',
            query: {
                'release_local': releaseLocal,
                'time_zone': timeZone,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Batch Activity Block
     * Block, or unblock, the users with these emails from an activity.
     *
     * Best effort, one user at a time: a failure for one is printed and the
     * rest carry on. Adding a block a user already has stores a second, and
     * removing then fails for that user, silently. Answers nothing.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activityBlockBatch({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__activity__BatchActivityBlock__Request,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/block/batch',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activity Slug
     * An activity's slug, or null if it has none.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activitySlugGet({
        activityId,
        autoconnect,
    }: {
        activityId: string,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/activity/slug',
            query: {
                'activity_id': activityId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Set Activity Slug
     * Give an activity this slug, replacing any it had, by writing it into
     * its settings file. Links made with the old slug stop working. 400 if any
     * activity already has it, this one included; 422 for one that isn't
     * lowercase letters, digits and dashes. Answers `{"status": "ok"}`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static activitySlugSet({
        activityId,
        slug,
        autoconnect,
    }: {
        activityId: string,
        slug: string,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/activity/slug',
            query: {
                'activity_id': activityId,
                'slug': slug,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Create User
     * The user with this email, made if there is none. Platform admins only.
     * Emails are stored lowercased, and found whatever their case.
     *
     * An agent signed in as an admin may make users, but not say who is a
     * platform admin: that would let it make an account that keeps an admin's
     * reach after its own token is revoked. A guest (`User.guest`) is never
     * made one (400): their account is anybody's who holds a guest link.
     * @returns routes__admin__user__CreateUser__Response Successful Response
     * @throws ApiError
     */
    public static userCreate({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__user__CreateUser__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__user__CreateUser__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/user/create',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Enroll User
     * Enroll a user in a course with a role, or change the role they have
     * there. Platform admins only.
     * @returns routes__admin__user__EnrollUser__Response Successful Response
     * @throws ApiError
     */
    public static userEnroll({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__user__EnrollUser__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__user__EnrollUser__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/user/enroll',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Drop User
     * Take a user out of a course; the answer names the enrollment that went.
     * Their workspaces stay. 404 if they were not enrolled. Platform admins
     * only.
     * @returns routes__admin__user__EnrollUser__Response Successful Response
     * @throws ApiError
     */
    public static userDropCourse({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__user__DropUser__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__user__EnrollUser__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/user/enroll/drop',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get User Id
     * The encoded id of the user with exactly this email (no lowercasing).
     * 404 if there is none. Platform admins only.
     * @returns string Successful Response
     * @throws ApiError
     */
    public static userGetId({
        email,
        autoconnect,
    }: {
        email: string,
        autoconnect?: any,
    }): CancelablePromise<string> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/user/id',
            query: {
                'email': email,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Populate Starter Files
     * Make an activity's starter files exactly these: each is written into
     * the activity's files (`/activity`) at its path, and the activity's
     * settings name exactly these as its starter files (`settings_files.edit`).
     * A file it named before and not now stays in `/activity`, no longer a
     * starter file. One named before and now keeps what its settings show
     * above it (`metadata`). 403 unless the caller administers the activity's
     * course.
     *
     * WHAT REACHES A WORKSPACE. The server gives each workspace every starter
     * file it has not been given yet, when its owner next opens it
     * (`routes/workspace/starter_files.py`). So a new file reaches every
     * workspace, old ones included, on its owner's next open. A file changed
     * here changes no workspace that already has it. A file a student deleted
     * is not given back.
     *
     * 400, before anything changes, for paths no workspace could hold: an
     * empty one, one spelled two ways, or a file at a path another file needs
     * as a folder (`wsfs.place.parsed`).
     * @returns routes__admin__file_system__SetStarterFiles__Response Successful Response
     * @throws ApiError
     */
    public static postAdminFsStarter({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__admin__file_system__SetStarterFiles__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__admin__file_system__SetStarterFiles__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/fs/starter_files',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Starter Files
     * An activity's starter files that hold text, by their path in a
     * student's work: what its settings name in its files, folders opened out.
     * 403 unless the caller administers the activity's course.
     * @returns routes__admin__file_system__SetStarterFiles__Entry Successful Response
     * @throws ApiError
     */
    public static getAdminFsStarter({
        activityId,
        autoconnect,
    }: {
        activityId: string,
        autoconnect?: any,
    }): CancelablePromise<Record<string, routes__admin__file_system__SetStarterFiles__Entry>> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/fs/starter_files',
            query: {
                'activity_id': activityId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Agent Tokens
     * Every agent token ever issued, revoked and expired ones too.
     * @returns AgentTokens Successful Response
     * @throws ApiError
     */
    public static adminAgentTokens({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<AgentTokens> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/agent/tokens',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Issue Agent Token
     * A new agent token, shown in this answer and never again.
     * @returns IssuedAgentToken Successful Response
     * @throws ApiError
     */
    public static adminAgentTokenIssue({
        requestBody,
        autoconnect,
    }: {
        requestBody: IssueAgentToken,
        autoconnect?: any,
    }): CancelablePromise<IssuedAgentToken> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/agent/token',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Revoke Agent Token
     * Stops the token signing in from now on. An access token it already
     * got lasts out its few minutes. Revoking twice keeps the first time.
     * @returns AgentTokenEntry Successful Response
     * @throws ApiError
     */
    public static adminAgentTokenRevoke({
        requestBody,
        autoconnect,
    }: {
        requestBody: RevokeAgentToken,
        autoconnect?: any,
    }): CancelablePromise<AgentTokenEntry> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/agent/token/revoke',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Overview
     * Everything the LTI panel shows: this tool's addresses, the platforms
     * registered, and the LMS courses that have launched it.
     * @returns LtiOverview Successful Response
     * @throws ApiError
     */
    public static adminLti({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<LtiOverview> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/admin/lti',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Save Platform
     * Register a platform, or change one (with `id`); answers it with its id.
     *
     * 409 if another platform has the same issuer and client id, or if this
     * one's would change after people or courses have launched from it.
     * @returns LtiPlatformEntry Successful Response
     * @throws ApiError
     */
    public static adminLtiPlatformSave({
        requestBody,
        autoconnect,
    }: {
        requestBody: LtiPlatformEntry,
        autoconnect?: any,
    }): CancelablePromise<LtiPlatformEntry> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/lti/platform',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Delete Platform
     * Unregister a platform. Its launches stop working; the accounts its
     * launches made stay, with their work.
     * @returns void
     * @throws ApiError
     */
    public static adminLtiPlatformDelete({
        id,
        autoconnect,
    }: {
        id: string,
        autoconnect?: any,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'DELETE',
            url: '/admin/lti/platform',
            query: {
                'id': id,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Connect Context
     * Connect a platform's course to a course here, or disconnect it.
     * @returns void
     * @throws ApiError
     */
    public static adminLtiContextConnect({
        requestBody,
        autoconnect,
    }: {
        requestBody: ConnectContext,
        autoconnect?: any,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/admin/lti/context',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Call Available
     * Whether calls are configured, so the workspace can offer one or not.
     * @returns CallAvailable Successful Response
     * @throws ApiError
     */
    public static callAvailable(): CancelablePromise<CallAvailable> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/call/available',
        });
    }
    /**
     * Call Token
     * What the browser needs to join the call of `workspace` (its encoded id).
     *
     * 404 when calls are not configured. 403 unless the caller may be in the
     * workspace (an id that does not decode counts as not), and 403 if it is
     * not shared yet.
     * @returns CallToken Successful Response
     * @throws ApiError
     */
    public static callToken({
        workspace,
        autoconnect,
    }: {
        workspace: string,
        autoconnect?: any,
    }): CancelablePromise<CallToken> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/call/token',
            query: {
                'workspace': workspace,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activities For User
     * The courses this user is enrolled in, each with its activities as they
     * see them there, in the order they are released: a block on them or on
     * their role in that course hides one, and they wait for its release
     * unless they administer that course (`routes/roles.py`). What the
     * workspace page lists for somebody who arrives without an activity.
     * @returns routes__activity__GetAllActivities__Response Successful Response
     * @throws ApiError
     */
    public static activitiesAll({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__activity__GetAllActivities__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/activity/all',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Collaboration Token
     * Which service this deployment uses and, with `room` (an entry's id),
     * what the browser needs to join that room. 403 unless the room is an
     * entry in a workspace the caller may read; somebody who may only read it
     * gets a token that can't change the room.
     * @returns CollaborationToken Successful Response
     * @throws ApiError
     */
    public static collaborationToken({
        room,
    }: {
        room?: (string | null),
    }): CancelablePromise<CollaborationToken> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/collaboration/token',
            query: {
                'room': room,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Room Read
     * What the room holds that a client at state vector `since` lacks, and
     * where the room itself stands.
     * @returns RoomRead Successful Response
     * @throws ApiError
     */
    public static collaborationRoomRead({
        room,
        since = '',
    }: {
        room: string,
        since?: string,
    }): CancelablePromise<RoomRead> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/collaboration/rooms/{room}',
            path: {
                'room': room,
            },
            query: {
                'since': since,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Room Send
     * Merge a client's update into its room, as the keeper hands one over.
     *
     * The room is in the body, not the path, so the generated client sends this
     * like every other body (`request(..., "body", ...)`).
     * @returns any Successful Response
     * @throws ApiError
     */
    public static collaborationRoomSend({
        requestBody,
    }: {
        requestBody: RoomSent,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/collaboration/rooms',
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Rooms Watch
     * Answer as soon as any of these rooms has changed since the version
     * given, rather than every time a tab asks.
     *
     * ONE PER TAB, for all its rooms: a browser keeps about six connections to
     * a host, the workspace's event stream holds one, and a watch per open file
     * would take the rest. Held open like a stream, so the admission gate waves
     * it through (`utils.admission.LONG_LIVED`): it holds no connection to the
     * database while it waits.
     * @returns RoomsChanged Successful Response
     * @throws ApiError
     */
    public static collaborationRoomsWatch({
        requestBody,
    }: {
        requestBody: RoomsWatched,
    }): CancelablePromise<RoomsChanged> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/collaboration/rooms/watch',
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Available
     * Whether Desmos is configured, so the whiteboard can show its tool or not.
     * @returns DesmosAvailable Successful Response
     * @throws ApiError
     */
    public static desmosAvailable(): CancelablePromise<DesmosAvailable> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/desmos/available',
        });
    }
    /**
     * Get
     * The Desmos API script, with the deployment's key.
     *
     * 404 when `DESMOS_API_KEY` is unset; 502 when desmos.com could not be
     * reached in `TRIES` attempts. Fetched once per process and kept.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static getDesmosJsGet(): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/desmos.js',
        });
    }
    /**
     * Get Info
     * Who is signed in. 400 if their account no longer exists, though their
     * access token still stands.
     * @returns routes__user__UserInfo__Response Successful Response
     * @throws ApiError
     */
    public static userInfo({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__user__UserInfo__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/user/info',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Workspace
     * A workspace the caller is subscribed to, and may still be in
     * (`routes/filesystems.access_to`).
     *
     * 403 if they are not, or if it does not exist: the two are not told apart.
     * @returns routes__workspace__endpoints__GetWorkspace__Response Successful Response
     * @throws ApiError
     */
    public static workspaceGet({
        workspaceId,
        autoconnect,
    }: {
        workspaceId: string,
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__GetWorkspace__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/',
            query: {
                'workspace_id': workspaceId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Create Workspace
     * A new workspace for the caller in an activity, and their subscription to it.
     *
     * 403 unless they may open the activity (`roles.require_may_open`: enrolled,
     * not blocked, and for a student, once its date has passed). Nothing stops
     * a second workspace in the same activity; `/workspace/default` opens the
     * one `filesystems.work_of` finds, the same one every time.
     * @returns routes__workspace__endpoints__CreateWorkspace__Response Successful Response
     * @throws ApiError
     */
    public static workspaceCreate({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__workspace__endpoints__CreateWorkspace__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__CreateWorkspace__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/create',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Subscribe To Workspace
     * Join somebody else's shared workspace. Joining twice is harmless.
     *
     * COURSE SHARING: the joiner must be in the workspace's course. Refused
     * with 400 when the workspace is the caller's own or is not shared; with
     * 403 unless the caller may open its activity (`roles.require_may_open`:
     * enrolled in any role, not blocked, and for a student, once it has
     * opened) or is a platform admin; and with 400 when a student would join
     * another student's workspace in an activity that is not peer-to-peer.
     * "Student" is relative to the workspace's course (`roles.is_student_in`):
     * staff there, and platform admins, may join any shared workspace in it.
     * 404 if there is no such workspace. See `test_who_may_join_a_shared_workspace`.
     *
     * Somebody who came in by the workspace's GUEST LINK is already in it, and
     * is answered as long as the link still lets them in, whether or not they
     * are in the course (`routes/workspace/guest_links.py`).
     * @returns routes__workspace__endpoints__SubscribeToWorkspace__Response Successful Response
     * @throws ApiError
     */
    public static workspaceSubscribe({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__workspace__endpoints__SubscribeToWorkspace__Request,
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__SubscribeToWorkspace__Response> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/subscribe',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Share Workspace
     * Share a workspace, so others may join it with `/workspace/subscribe`.
     * Sharing is never undone. 403 unless the caller owns it, as for
     * `/workspace/set-readonly`; 404 if there is no such workspace.
     * @returns void
     * @throws ApiError
     */
    public static workspaceShare({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__workspace__endpoints__ShareWorkspace__Request,
        autoconnect?: any,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/share',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activity Default
     * This user's workspace for an activity, making one if they have none.
     *
     * 403 unless they may open the activity (`roles.require_may_open`), even
     * when they already have a workspace there: a block or a later date holds
     * for a workspace made before it.
     *
     * PLACES THE ACTIVITY'S STARTER FILES this workspace was never given, before
     * answering, so the client finds them when it connects: every one for a new
     * workspace, and one an admin added since the last open for an old one. A
     * file once given is not given again, and a student's own file is never
     * overwritten. See `routes/workspace/starter_files.py`. The answer names
     * each starter file's path, not its text, with the text of the markdown
     * file its settings show above it (`metadata_text`).
     *
     * `model` forces which model answers here, instead of the configured one,
     * and the response carries THAT model's thinking levels back with it.
     *
     * A QUERY PARAMETER RATHER THAN SOMETHING THE CLIENT DECIDES ALONE, because
     * the levels have to come back with the model: which levels a model offers is
     * the server's knowledge, and a client that chose the model itself would then
     * have to be told the levels separately or guess them -- and a mismatched pair
     * offers settings that get refused when the question is asked. Naming it here
     * gets a coherent pair in one answer.
     *
     * FOR LOOKING AT A MODEL, NOT FOR RUNNING ONE: nothing is written down. An
     * unknown name is refused (422), and so is a model other than the
     * activity's for somebody who may not choose one (403): see
     * `routes/tutor_settings.py`.
     * @returns routes__workspace__endpoints__DefaultWorkspaceForActivity__Response Successful Response
     * @throws ApiError
     */
    public static activityDefaultGet({
        slugOrActivityId,
        model,
        autoconnect,
    }: {
        slugOrActivityId: string,
        model?: (string | null),
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__DefaultWorkspaceForActivity__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/default',
            query: {
                'slug_or_activity_id': slugOrActivityId,
                'model': model,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Activity Default For Owner
     * `owner`'s workspace in an activity, joined if the caller is not in it yet.
     *
     * `owner` is an encoded user id; when it is the caller's own, this is
     * `/workspace/default`. Otherwise the caller joins the owner's workspace by
     * the rules of `/workspace/subscribe`, which may refuse (400). 404 if the
     * owner has no workspace in the activity. Somebody else opening it places
     * no starter files: only the owner's own open does.
     *
     * `model` forces which model answers, exactly as it does on the route above
     * -- and it is handed on to both of the calls below, so that looking at
     * somebody else's workspace with a model named shows that model.
     *
     * WHO IS CHECKED. The caller, by `/workspace/subscribe`: in the course
     * (`roles.require_may_open`) or a platform admin, or let in by the
     * workspace's guest link. The owner, by `/workspace/default`'s own
     * `require_may_open`: a workspace whose owner may not open it opens for
     * nobody.
     *
     * SOMEBODY LET IN BY A GUEST LINK is not told the owner's email: it comes
     * back empty. The tutor's fields are the caller's, not the owner's
     * (`tutor_shown`): from outside the course, no tutor (`tutor` false) and
     * the layout without it. One of the course's own people who came by the
     * link has the tutor, told the activity's instructions by the server
     * (`llms/tutor/briefing.py`).
     * @returns routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response Successful Response
     * @throws ApiError
     */
    public static activityDefaultGetOwner({
        owner,
        slugOrActivityId,
        model,
        autoconnect,
    }: {
        owner: string,
        slugOrActivityId: string,
        model?: (string | null),
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/default/owner',
            query: {
                'owner': owner,
                'slug_or_activity_id': slugOrActivityId,
                'model': model,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Set Workspace Readonly
     * Make a workspace's files read-only, or writable again, for everybody
     * but its owner. 403 unless the caller owns it; 404 if there is none.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static workspaceSetReadonly({
        requestBody,
        autoconnect,
    }: {
        requestBody: routes__workspace__endpoints__SetWorkspaceReadonly__Request,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/set-readonly',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Get Subscribed Workspaces
     * Every workspace this user may move to from here: their own and those
     * they have joined, while they may still be in them
     * (`routes/filesystems.access_to`). A workspace whose activity has no slug
     * is left out.
     * @returns routes__workspace__endpoints__Subscribed__Response Successful Response
     * @throws ApiError
     */
    public static workspaceSubscribed({
        autoconnect,
    }: {
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__endpoints__Subscribed__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/subscribed',
            query: {
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Open Files
     * A course's or an activity's own files, or the tutor's notes on one
     * person, made the first time anybody may open them.
     *
     * - `kind=course`: the course's, named by `course` (encoded) or by an
     * `activity` in it;
     * - `kind=activity`: the activity's, named by `activity` (slug or encoded id);
     * - `kind=tutor`: the tutor's beside `user`'s work in `activity`;
     * - `kind=memory`: what every tutor keeps across the course.
     *
     * `user` is an encoded id, the owner of the work these go with, and
     * defaults to the caller. WHOSE NOTES they are is `filesystems.learner`,
     * as for the tutor's own folders, so this opens the `/tutor` and `/memory`
     * the tutor reads beside that work for the caller: staff naming a student
     * get the student's; a classmate in the student's shared work gets their
     * own, beside it. 403 unless the caller may read them
     * (`routes/filesystems.access`), checked before anything is made, and for
     * notes beside somebody else's work, unless the caller is in that work;
     * 404 for a tutor's notes beside work that doesn't exist yet; 400 for a
     * missing argument.
     * @returns routes__workspace__files__OpenFiles__Response Successful Response
     * @throws ApiError
     */
    public static workspaceFiles({
        kind,
        activity,
        course,
        user,
        model,
        autoconnect,
    }: {
        kind: 'course' | 'activity' | 'tutor' | 'memory',
        activity?: (string | null),
        course?: (string | null),
        user?: (string | null),
        model?: (string | null),
        autoconnect?: any,
    }): CancelablePromise<routes__workspace__files__OpenFiles__Response> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/files',
            query: {
                'kind': kind,
                'activity': activity,
                'course': course,
                'user': user,
                'model': model,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Guest Link Standing
     * Whether the owner may make a guest link for this workspace, and
     * whether one is live. Its owner only (403).
     * @returns GuestLinkStanding Successful Response
     * @throws ApiError
     */
    public static workspaceGuestLinkGet({
        workspaceId,
        autoconnect,
    }: {
        workspaceId: string,
        autoconnect?: any,
    }): CancelablePromise<GuestLinkStanding> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/workspace/guest-link',
            query: {
                'workspace_id': workspaceId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Make Guest Link
     * A new guest link for the caller's own workspace, replacing any it had:
     * the old URL stops working, though whoever came in by it stays. Shares
     * the workspace too.
     *
     * 403 unless the caller owns it and is no guest, and its activity allows
     * guest links. Refused to an agent's session, since a link is a
     * credential of its own (`refuse_agent_sessions`).
     * @returns GuestLinkSecret Successful Response
     * @throws ApiError
     */
    public static workspaceGuestLinkMake({
        requestBody,
        autoconnect,
    }: {
        requestBody: GuestLinkWorkspace,
        autoconnect?: any,
    }): CancelablePromise<GuestLinkSecret> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/guest-link',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Revoke Guest Link
     * End this workspace's guest link, and the access of everybody who came
     * in by one. Harmless when there is none. Its owner only (403), whether or
     * not they may still be in it.
     * @returns void
     * @throws ApiError
     */
    public static workspaceGuestLinkRevoke({
        workspaceId,
        autoconnect,
    }: {
        workspaceId: string,
        autoconnect?: any,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'DELETE',
            url: '/workspace/guest-link',
            query: {
                'workspace_id': workspaceId,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Redeem Guest Link
     * Open a guest link: let the opener into its workspace, as themselves if
     * signed in, else as a new guest signed in by the refresh cookie this
     * sets. The answer says where to land. See the module's docstring.
     *
     * 404 for a link revoked, replaced or never made; 403 when its activity no
     * longer allows guest links, its owner can no longer open the workspace,
     * or it has let in `MOST_GUESTS` already. Nobody is made a guest before
     * the link is known to be good.
     * @returns GuestLinkLanding Successful Response
     * @throws ApiError
     */
    public static workspaceGuestLinkRedeem({
        requestBody,
        autoconnect,
    }: {
        requestBody: GuestLinkSecret,
        autoconnect?: any,
    }): CancelablePromise<GuestLinkLanding> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/workspace/guest-link/redeem',
            query: {
                'autoconnect': autoconnect,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Initialize
     * A reader is answered like anybody else: their queued changes come
     * back refused (`Refusal.READ_ONLY`), their snapshots are recorded.
     * @returns InitializeResponse Successful Response
     * @throws ApiError
     */
    public static initializeWsfsWorkspacesWorkspaceIdInitializePost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: InitializeRequest,
    }): CancelablePromise<InitializeResponse> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/initialize',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Transact
     * A change from somebody who may only read is refused, 409 with
     * `Refusal.READ_ONLY`, as a change the workspace can't take is.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static transactWsfsWorkspacesWorkspaceIdTransactionsPost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: (Create | Delete | Rename | Reparent | Move | Write | Snapshot | Execute),
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/transactions',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Add Files
     * Add these files, at these paths, with this text.
     *
     * THE ADDITIVE HALF of `place`, and the only half with a URL. A client
     * logged in on behalf of a user putting files into that user's workspace
     * is an ordinary thing to mean, and having to walk the tree, mint an id
     * per folder and chain CAS tokens by hand to say it is a tax on saying
     * something harmless. What it may NOT mean is the rest of `place`:
     * `overwrite=False` is passed here and not read from the body, and
     * `prune` has no field at all -- so nothing arriving over this route can
     * change text it did not write or delete anything whatsoever.
     *
     * A path already holding something else is refused, per path, rather
     * than written over, and everything that had nowhere to conflict still
     * lands. That is the same shape every other refusal in this package has
     * and the reason this answers 200 with a list rather than 409 with
     * nothing: one occupied path is a fact about the workspace, not a
     * malformed call.
     *
     * REPEATABLE, like the function behind it. A path already holding
     * exactly this text is `unchanged` -- no transaction, no event, no
     * flicker for anybody with the file open -- so a client that cannot tell
     * whether its last attempt landed can simply send it again.
     *
     * 400, and only 400, for `place.Unusable`: a path that is not a path,
     * one path spelled two ways, or one path asked to be both a file and the
     * folder above another. That is the CALL being wrong, it is caught
     * before anything is written, and a workspace half-described by it would
     * be a state nobody asked for.
     *
     * ANSWERED BEFORE THE ROOMS ARE FILLED. Filling is three calls to the
     * collaboration server per file, and a fresh workspace is nothing but
     * new files -- awaited here, a 29-file problem set took ten seconds to
     * answer, and five students arriving together forty. It is started
     * instead and left running (see `warm_later`), and files larger than
     * `WARM_AHEAD_MOST_CHARS` are left for their first open.
     * @returns Placed Successful Response
     * @throws ApiError
     */
    public static addFilesWsfsWorkspacesWorkspaceIdFilesPost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: PlacementRequest,
    }): CancelablePromise<Placed> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/files',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Store
     * Under a workspace because that is the only question a host's
     * `authorize` can answer -- which is also why the id appears in the path
     * and not in this signature: the host's dependency is what reads it. The
     * bytes themselves are stored once for the deployment and named by their
     * hash -- two workspaces holding the same file hold one copy -- but
     * somebody who may reach no workspace at all may not fill the
     * deployment's disk either.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static storeWsfsWorkspacesWorkspaceIdBlobsDigestPut({
        workspaceId,
        digest,
    }: {
        workspaceId: string,
        digest: string,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'PUT',
            url: '/wsfs/workspaces/{workspace_id}/blobs/{digest}',
            path: {
                'workspace_id': workspaceId,
                'digest': digest,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Fetch Blob
     * Served only to a workspace that WRITES these bytes somewhere.
     *
     * A hash is not a secret: it travels in `X-Content-Hash`, in every
     * `BinaryBody`, and through any client that ever held the file. So
     * knowing one buys nothing here -- the caller has to be someone the host
     * lets into a workspace whose own content log names it.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static fetchBlobWsfsWorkspacesWorkspaceIdBlobsDigestGet({
        workspaceId,
        digest,
    }: {
        workspaceId: string,
        digest: string,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/blobs/{digest}',
            path: {
                'workspace_id': workspaceId,
                'digest': digest,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Store Asset
     * Bytes this workspace keeps without them being a file: stored like
     * any blob, and recorded as the workspace's so `fetch_blob` serves them
     * back. See `LooseBlobRow`.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static storeAssetWsfsWorkspacesWorkspaceIdAssetsDigestPut({
        workspaceId,
        digest,
        purpose = 'board',
    }: {
        workspaceId: string,
        digest: string,
        purpose?: string,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'PUT',
            url: '/wsfs/workspaces/{workspace_id}/assets/{digest}',
            path: {
                'workspace_id': workspaceId,
                'digest': digest,
            },
            query: {
                'purpose': purpose,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Content
     * Omitting `content` asks for the entry's newest.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static contentWsfsWorkspacesWorkspaceIdEntriesEntryIdContentGet({
        workspaceId,
        entryId,
        content,
    }: {
        workspaceId: string,
        entryId: string,
        content?: (string | null),
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/entries/{entry_id}/content',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            query: {
                'content': content,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * History
     * What this file has said, newest first.
     *
     * Scoped to the CALLER for everything except what the workspace
     * accepted: a draft is work that reached nobody, so the author is the
     * only person who has ever seen it, and listing somebody else's would
     * publish typing they never shared.
     *
     * Paged by `before` rather than by an offset, because rows arrive while
     * somebody is reading and an offset would show one twice or skip one.
     * @returns History Successful Response
     * @throws ApiError
     */
    public static historyWsfsWorkspacesWorkspaceIdEntriesEntryIdHistoryGet({
        workspaceId,
        entryId,
        before,
        limit = 10,
    }: {
        workspaceId: string,
        entryId: string,
        before?: (string | null),
        limit?: number,
    }): CancelablePromise<History> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/entries/{entry_id}/history',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            query: {
                'before': before,
                'limit': limit,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Watched
     * The files of this workspace the app acts on (`watch.py`), each with
     * its schema, the version in effect and what is wrong with the version it
     * holds. Empty for a workspace with none.
     * @returns WatchedState Successful Response
     * @throws ApiError
     */
    public static watchedWsfsWorkspacesWorkspaceIdWatchedGet({
        workspaceId,
    }: {
        workspaceId: string,
    }): CancelablePromise<Array<WatchedState>> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/watched',
            path: {
                'workspace_id': workspaceId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Executions
     * What running this file has produced, newest first.
     * @returns Executions Successful Response
     * @throws ApiError
     */
    public static executionsWsfsWorkspacesWorkspaceIdEntriesEntryIdExecutionsGet({
        workspaceId,
        entryId,
        limit = 20,
    }: {
        workspaceId: string,
        entryId: string,
        limit?: number,
    }): CancelablePromise<Executions> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/entries/{entry_id}/executions',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            query: {
                'limit': limit,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Snapshot Taken
     * Which entries a snapshot named, and at which versions.
     * @returns SnapshotTaken Successful Response
     * @throws ApiError
     */
    public static snapshotTakenWsfsWorkspacesWorkspaceIdSnapshotsSnapshotIdGet({
        workspaceId,
        snapshotId,
    }: {
        workspaceId: string,
        snapshotId: string,
    }): CancelablePromise<SnapshotTaken> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/snapshots/{snapshot_id}',
            path: {
                'workspace_id': workspaceId,
                'snapshot_id': snapshotId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Stranded Drafts
     * Work that is still only where it was typed.
     *
     * Uncleared drafts, which is the one question a client cannot answer for
     * itself: the case worth reporting is the machine that never came back,
     * and its own record of what it was holding went with it.
     * @returns StrandedDrafts Successful Response
     * @throws ApiError
     */
    public static strandedDraftsWsfsWorkspacesWorkspaceIdDraftsGet({
        workspaceId,
    }: {
        workspaceId: string,
    }): CancelablePromise<StrandedDrafts> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/drafts',
            path: {
                'workspace_id': workspaceId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Clear Drafts
     * These drafts' work has since reached everybody else.
     *
     * Cleared, not deleted. The row is still what that client had, and a
     * snapshot may still name it.
     * @returns void
     * @throws ApiError
     */
    public static clearDraftsWsfsWorkspacesWorkspaceIdDraftsClearedPost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: Clearing,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/drafts/cleared',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Reconstruction
     * What a client was looking at, from the transactions it wrote down.
     *
     * A POST because the question is a list, and a long one -- a snapshot of
     * a whole workspace names four tokens per entry. Nothing is mutated.
     *
     * The work is `reconstruct.reconstructed`, which anything inside this
     * process can call directly. An assistant assembling the files a user
     * could see when they asked a question wants the same answer this
     * returns, and should not have to make an HTTP request to itself for it.
     * @returns ReconstructionResponse Successful Response
     * @throws ApiError
     */
    public static reconstructionWsfsWorkspacesWorkspaceIdReconstructionPost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: ReconstructionRequest,
    }): CancelablePromise<ReconstructionResponse> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/reconstruction',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Events
     * The token is the credential here -- EventSource cannot carry a
     * header, which is why it is single-use and position-bound.
     * @returns StreamEvent One `data:` line per event, in position order, and a `: hb` comment every heartbeat. Declared here because this payload is what a client's confirmed map is mutated by -- an undeclared one could not be generated. Beside them, `event: watched` events, each a `WatchedState` without its schema: where a watched file stands, once for each as the stream opens and again whenever a check changes it.
     * @throws ApiError
     */
    public static eventsWsfsWorkspacesWorkspaceIdStreamGet({
        workspaceId,
        token,
    }: {
        workspaceId: string,
        token: string,
    }): CancelablePromise<StreamEvent> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/stream',
            path: {
                'workspace_id': workspaceId,
            },
            query: {
                'token': token,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Ensure Room
     * Make this entry's room exist and say what the file says.
     *
     * Idempotent, and the only way a room is ever filled. Free when there is
     * nothing to do, which is the common case by a wide margin: the common
     * reason to ask is that somebody just saved and every other client with
     * the file open heard about it.
     *
     * A null base is not a failure. It is what a file that is not text a
     * room can hold answers -- bytes written over it, or a deletion -- and
     * the caller's own read is the first moment anybody could know that.
     * @returns RoomStanding Successful Response
     * @throws ApiError
     */
    public static ensureRoomWsfsWorkspacesWorkspaceIdRoomsEntryIdPost({
        workspaceId,
        entryId,
    }: {
        workspaceId: string,
        entryId: string,
    }): CancelablePromise<RoomStanding> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/rooms/{entry_id}',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Warm Room
     * Fill this room now, so that opening the file later is instant.
     *
     * Creating a room, asking what it holds and filling it is three calls to
     * the collaboration server and takes a second or two. Somebody opening a
     * file waits for all of it, because an editor bound to a room that has
     * not been filled shows an empty document and then saves that over the
     * real file.
     *
     * Nobody is waiting when a file is CREATED, so that is where this
     * belongs -- whether a person made it or a workspace was cloned for one.
     * Answered before the work starts, because the answer is not the point.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static warmRoomWsfsWorkspacesWorkspaceIdRoomsEntryIdWarmPost({
        workspaceId,
        entryId,
    }: {
        workspaceId: string,
        entryId: string,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/rooms/{entry_id}/warm',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Room Stored
     * A member of this room wrote the file.
     *
     * The cheap half of the whole design: this host is told where the file
     * now stands instead of every client that hears about the write asking
     * the collaboration server what the room contains. One POST here, and
     * everybody else's settle finds nothing to do.
     * @returns void
     * @throws ApiError
     */
    public static roomStoredWsfsWorkspacesWorkspaceIdRoomsEntryIdStoredPost({
        workspaceId,
        entryId,
        requestBody,
    }: {
        workspaceId: string,
        entryId: string,
        requestBody: RoomStored,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/rooms/{entry_id}/stored',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Hand Over
     * Put a client's own document update into the room for it.
     *
     * The one thing a client cannot do for itself when it can reach this
     * host and not the collaboration server. Its work is already kept as a
     * draft and cannot be lost -- but nobody else would see it until that
     * connection came back, which can be a long time and is not a good
     * enough reason.
     *
     * FORWARDED, NOT INTERPRETED. The update carries its own identities, so
     * it merges exactly once however many routes it arrives by, including
     * this client's own connection when that returns.
     *
     * Sized like a blob, and for the same reason: this is the one route here
     * whose body a caller chooses the length of.
     * @returns void
     * @throws ApiError
     */
    public static handOverWsfsWorkspacesWorkspaceIdRoomsEntryIdUpdatesPost({
        workspaceId,
        entryId,
    }: {
        workspaceId: string,
        entryId: string,
    }): CancelablePromise<void> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/rooms/{entry_id}/updates',
            path: {
                'workspace_id': workspaceId,
                'entry_id': entryId,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Ask
     * Put a question to the tutor, and say where to hear the answer.
     *
     * TWO CALLS, NOT ONE. Answering takes seconds and a request should not,
     * so this records the question, starts the work and returns -- and the
     * stream below attaches to work that is already under way. A client that
     * never attaches changes nothing: the answer is written down when it
     * finishes, because a person who asks and closes the tab has still
     * asked.
     *
     * ASKING TWICE IS ANSWERED ONCE. The message id is the client's, so a
     * retried request finds its own question already here. It still gets a
     * token, because the reason to retry is usually that the first answer
     * never arrived.
     *
     * A MODEL AND A LEVEL ARE CHECKED BEFORE ANYTHING IS WRITTEN. Neither
     * is rounded to something workable: a name the tutor does not offer is a
     * bad request and is answered as one, ahead of the question row, so a
     * typo does not leave a turn in somebody's transcript that was never put
     * to anybody.
     *
     * REFUSED HERE, CLAMPED IN THE PANEL, and the split is the point. The
     * models route says which levels each model has, so a panel draws only
     * those and a person cannot pick a level that does not exist; a level
     * arriving from a course configuration -- which nobody is looking at,
     * and which may name `off` for a model that has no `off` -- is moved to
     * the nearest one there BEFORE it is sent. What reaches here is
     * therefore always somebody's actual choice, and a wrong one is worth
     * saying out loud rather than quietly answering differently.
     * @returns Asked Successful Response
     * @throws ApiError
     */
    public static askWsfsWorkspacesWorkspaceIdChatPost({
        workspaceId,
        requestBody,
    }: {
        workspaceId: string,
        requestBody: Asking,
    }): CancelablePromise<Asked> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/chat',
            path: {
                'workspace_id': workspaceId,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Conversation
     * This person's conversation here, newest first.
     *
     * Scoped to the caller as well as the workspace: a workspace can have
     * more than one person in it, and what somebody asked a tutor is theirs.
     * @returns Transcript Successful Response
     * @throws ApiError
     */
    public static conversationWsfsWorkspacesWorkspaceIdChatGet({
        workspaceId,
        before,
        limit = 10,
    }: {
        workspaceId: string,
        before?: (string | null),
        limit?: number,
    }): CancelablePromise<Transcript> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/chat',
            path: {
                'workspace_id': workspaceId,
            },
            query: {
                'before': before,
                'limit': limit,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Tool Answered
     * The browser, reporting on a tool the tutor asked it to use.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static toolAnsweredWsfsWorkspacesWorkspaceIdChatToolsPost({
        workspaceId,
        token,
        call,
        requestBody,
    }: {
        workspaceId: string,
        token: string,
        call: string,
        requestBody: ToolAnswer,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'POST',
            url: '/wsfs/workspaces/{workspace_id}/chat/tools',
            path: {
                'workspace_id': workspaceId,
            },
            query: {
                'token': token,
                'call': call,
            },
            body: requestBody,
            mediaType: 'application/json',
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Hear
     * The answer, as it is written.
     *
     * The token names a generation running in this process rather than a
     * durable fact, so it is not spent by being read: a page that reloaded
     * mid-answer picks the same one up again. What retires it is the answer
     * being old, not somebody having heard it.
     * @returns Answering One `data:` line per delta, then one saying it ended. Declared so a client can be generated against it.
     * @throws ApiError
     */
    public static hearWsfsWorkspacesWorkspaceIdChatStreamGet({
        workspaceId,
        token,
    }: {
        workspaceId: string,
        token: string,
    }): CancelablePromise<Answering> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/wsfs/workspaces/{workspace_id}/chat/stream',
            path: {
                'workspace_id': workspaceId,
            },
            query: {
                'token': token,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Development Login
     * A refresh token for `email`, made a user if new, in the body. For
     * scripts; a browser wants `/dev/session`. The email is lowercased, as every
     * sign-in does.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static devAuth({
        email,
        autoconnect,
    }: {
        email: string,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/dev/login',
            query: {
                'email': email,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Development Session
     * Become `email` and land on `route`, creating the user if it is new.
     *
     * `dev.auth` above hands back a refresh token in the body, which leaves the
     * caller to install it; a browser cannot. This sets the same cookie the real
     * login sets and redirects, so the app authorizes for the ordinary reason and
     * no page needs a development branch of its own.
     *
     * Visit once and the session lasts as long as any other:
     *
     * /api/dev/session?email=you@example.edu&route=%2Fapp%2F%3Factivity%3D<slug>
     *
     * `route` carries its own query string, so it has to arrive encoded. Note also
     * that the cookie is `Secure`: browsers accept it over `http://localhost` but
     * drop it silently over a LAN address, which looks like a redirect loop.
     *
     * The login page's development form is a plain GET form to this route. The
     * email is lowercased, as every sign-in does.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static devSession({
        email,
        route = '/',
        autoconnect,
    }: {
        email: string,
        route?: string,
        autoconnect?: any,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/dev/session',
            query: {
                'email': email,
                'route': route,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Code
     * Answer with `status_code`: a message for 2xx and 3xx, an error for
     * anything else. For trying how the client handles each.
     * @returns any Successful Response
     * @throws ApiError
     */
    public static devStatus({
        statusCode,
    }: {
        statusCode: number,
    }): CancelablePromise<any> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/dev/code',
            query: {
                'status_code': statusCode,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
    /**
     * Db
     * An HTML table of every row of `model` (a class name in
     * `database.models.all`), optionally only those whose `column` contains
     * `value`, case-insensitively. Cells are cut at 100 characters unless
     * `full`. Values are not escaped.
     * @returns string Successful Response
     * @throws ApiError
     */
    public static devDb({
        model,
        column,
        value,
        full = false,
        autoconnect,
    }: {
        model: string,
        /**
         * Column to filter by
         */
        column?: (string | null),
        /**
         * Value to filter for
         */
        value?: (string | null),
        /**
         * Whether to show full entries
         */
        full?: boolean,
        autoconnect?: any,
    }): CancelablePromise<string> {
        return __request(OpenAPI, {
            method: 'GET',
            url: '/dev/db',
            query: {
                'model': model,
                'column': column,
                'value': value,
                'full': full,
                'autoconnect': autoconnect,
            },
            errors: {
                422: `Validation Error`,
            },
        });
    }
}
