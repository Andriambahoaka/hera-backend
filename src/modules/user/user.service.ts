import bcrypt from "bcrypt";
import streamifier from "streamifier";

import User, { IUser } from "./user.model";
import UserType from "./userType.model";
import DeviceAccess, { AccessLevel } from "../device/deviceAccess.model";
import { NotificationService } from "../notification/notification.service";
import cloudinary from "../../core/config/cloudinary";

import { AppError } from "../../core/errors/app.error";
import { USER_ERRORS } from "./user.errors";
import { SUCCESS } from "../../core/utils/messages.util";

import mongoose from "mongoose";

import { AUTH_ERRORS } from "../auth/auth.errors";
import { CreateUserDto } from "./dto/user.dto";

import { generateTempPassword } from "../../shared/utils/password.util";
import * as emailService from "../../infrastructure/email/email.service";
import { DeviceService } from "../device/device.service";
import { ActivityService } from "../activity/activity.service";
import Activity, { ActivityType } from "../activity/activity.model";
import { getActivityActor } from "../activity/activity.helper";
import Notification from "../notification/notification.model";
import Device from "../device/device.model";
import { USER_TYPE } from "./enums/userType.enum";

export class UserService {
  // =============================
  // CLOUDINARY
  // =============================
  static uploadFromBuffer(fileBuffer: Buffer) {
    return new Promise<any>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: "hera/users/profile-images" },
        (error, result) => {
          if (error) return reject(error);
          resolve(result);
        }
      );

      streamifier.createReadStream(fileBuffer).pipe(stream);
    });
  }

  // =============================
  // HELPERS
  // =============================
  static async findUserOrFail(id: string) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(USER_ERRORS.INVALID_USER_ID);
    }

    const user = await User.findById(id);

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    return user;
  }

  // =============================
  // SERVICES
  // =============================

  static async getMe(userId: string) {
    const user = await User.findById(userId).select("-password -imagePublicId -devicesToken");

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    return user;
  }

  static async createUser(data: CreateUserDto) {
    const existingUser = await User.findOne({ email: data.email });

    if (existingUser) throw new AppError(AUTH_ERRORS.USER_EXISTS);

    const hashedPassword = await bcrypt.hash(data.password, 10);

    if (data.ownerId) {
      if (!mongoose.Types.ObjectId.isValid(data.ownerId)) {
        throw new AppError(AUTH_ERRORS.INVALID_OWNER_ID);
      }

      const ownerUser = await User.findById(data.ownerId);
      if (!ownerUser) throw new AppError(AUTH_ERRORS.OWNER_NOT_FOUND);
    }

    const user = await User.create({
      name: data.name,
      email: data.email,
      password: hashedPassword,
      phoneNumber: data.phoneNumber || null,
      userType: data.userType,
      ownerId: data.ownerId || null,
    });

    return user;
  }

  static async addMember(actorId: string, data: CreateUserDto) {
    const tempPassword = generateTempPassword();

    const actor = await User.findById(actorId).select("name");

    if (!actor) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    const user = await UserService.createUser({
      ...data,
      password: tempPassword
    });

    await DeviceService.setMultipleAccess(user._id, data.accessList);

    await emailService.sendWelcomeEmail(
      user.name,
      user.email,
      tempPassword
    );

    if (!user.ownerId) {
      throw new AppError(USER_ERRORS.OWNER_ID_REQUIRED);
    }


    await ActivityService.addActivity({
      ownerId: user.ownerId.toString(),

      type: ActivityType.ADD_MEMBER,

      actor: {
        _id: actor._id.toString(),
        name: actor.name,
      },

      targetUser: {
        _id: user._id.toString(),
        name: user.name,
      },
    });

    return {
      message: SUCCESS.MEMBER_CREATED,
    };
  }

  static async updateMember(actorId: string, userId: string, fields: Partial<IUser>, accessList: any[]) {


    const oldUser = await User.findById(userId);

    if (!oldUser) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    // accessList, when sent, is the member's complete selection: devices left
    // out (unchecked in the app) lose their access.
    const accessListSent = Array.isArray(accessList);

    const roleChanged =
      fields.userType &&
      fields.userType !== oldUser.userType;

    const user = await User.findOneAndUpdate(
      { _id: userId },
      { $set: fields },
      { new: true }
    );

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    if (!oldUser.ownerId) {
      throw new AppError(USER_ERRORS.OWNER_ID_REQUIRED);
    }

    const accessChanges = accessListSent
      ? await DeviceService.setMultipleAccess(userId, accessList, { replace: true })
      : [];

    if (accessChanges.length) {

      await ActivityService.addActivity({
        ownerId: oldUser.ownerId.toString(),

        type: ActivityType.UPDATE_ACCESS,

        actor: await getActivityActor(actorId),

        targetUser: {
          _id: oldUser._id.toString(),
          name: oldUser.name,
        },
      });
    }

    if (roleChanged) {
      await ActivityService.addActivity({
        ownerId: oldUser.ownerId.toString(),

        type: ActivityType.UPDATE_ROLE,

        actor: await getActivityActor(actorId),

        targetUser: {
          _id: oldUser._id.toString(),
          name: oldUser.name,
        },
      });
    }

    return user;
  }

  static async uploadImageFile(id: string, fileBuffer: Buffer) {
    const user = await this.findUserOrFail(id);

    const oldImagePublicId = user.imagePublicId;

    const result = await this.uploadFromBuffer(fileBuffer);

    user.imageUrl = result.secure_url;
    user.imagePublicId = result.public_id;

    await user.save();

    if (oldImagePublicId) {
      await cloudinary.uploader.destroy(oldImagePublicId);
    }

    return {
      imageUrl: result.secure_url,
    };
  }

  static async findAllUsers() {
    const users = await User.find().select("-password -firstLogin -devicesToken -imagePublicId");

    return {
      message: SUCCESS.USERS_FETCHED,
      users,
    };
  }

  static async findAllMembers(userId: string) {
    const user = await User.findById(userId)
      .select("_id ownerId")
      .lean();

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    const ownerId = user.ownerId ?? user._id.toString();

    return User.find({
      $or: [
        { _id: ownerId },
        { ownerId },
      ],
    }).lean();
  }

  static async updatePassword(userId: string, oldPassword: string, newPassword: string) {
    const user = await User.findById(userId).select("+password");

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    const isMatch = await bcrypt.compare(oldPassword, user.password);

    if (!isMatch) {
      throw new AppError(USER_ERRORS.OLD_PASSWORD_INCORRECT);
    }

    user.password = await bcrypt.hash(newPassword, 10);

    await user.save();

    return { message: SUCCESS.PASSWORD_UPDATED };
  }

  static async createPassword(userId: string, newPassword: string) {
    const user = await User.findById(userId);

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.firstLogin = false;

    await user.save();

    return { message: SUCCESS.PASSWORD_UPDATED };
  }

  static async deleteUserById(actorId: string, id: string) {
    const user = await this.findUserOrFail(id);

    // Tell the member's app it lost access, before its tokens disappear.
    const accesses = await DeviceAccess.find({ userId: id })
      .populate<{ device: { deviceId: string } | null }>("device", "deviceId")
      .lean();
    await NotificationService.sendAccessChanged(
      id,
      accesses
        .filter((a) => a.device)
        .map((a) => ({ deviceId: a.device!.deviceId, accessLevel: AccessLevel.NONE }))
    );

    await DeviceAccess.deleteMany({ userId: id });
    await User.findByIdAndDelete(id);

    if (user) {
      await ActivityService.addActivity({
        ownerId: user.ownerId!.toString(),

        type: ActivityType.DELETE_MEMBER,

        actor: await getActivityActor(actorId),

        targetUser: {
          _id: user._id.toString(),
          name: user.name,
        },
      });
    }


    return { message: SUCCESS.USER_DELETED };
  }

  static async getUserIdByEmail(email: string) {
    if (!email) {
      throw new AppError(USER_ERRORS.EMAIL_REQUIRED);
    }

    const user = await User.findOne({ email }).select("_id");

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    return user._id;
  }

  static async findAllOwners() {
    const children = await User.find().select("ownerId").lean();

    const ownerIds = new Set(
      children.filter((u) => u.ownerId).map((u) => u.ownerId!.toString())
    );

    const owners = await User.find({
      $or: [{ _id: { $in: Array.from(ownerIds) } }, { ownerId: null }],
    })
      .select("-password -userType -firstLogin -devicesToken -imagePublicId -ownerId")
      .lean();

    return {
      message: SUCCESS.OWNERS_FETCHED,
      owners,
    };
  }

  static async addUserType(type_id: number, name: string) {
    if (!type_id || !name) {
      throw new AppError(USER_ERRORS.USER_TYPE_REQUIRED);
    }

    const userType = await UserType.create({ type_id, name });

    return {
      message: SUCCESS.USER_TYPE_CREATED,
      userType,
    };
  }

  static async addDeviceToken(userId: string, deviceToken: string) {
    // A push token identifies one phone: detach it from any account previously
    // used on that phone, so it stops receiving that household's alerts.
    await User.updateMany(
      { _id: { $ne: userId }, devicesToken: deviceToken },
      { $pull: { devicesToken: deviceToken } }
    );
    await User.updateOne(
      { _id: userId },
      { $addToSet: { devicesToken: deviceToken } }
    );

    return {
      message: SUCCESS.TOKEN_ADDED,
    };
  }

  static async logout(userId: string, deviceToken: string) {
    if (deviceToken) {
      await User.findByIdAndUpdate(userId, {
        $pull: {
          devicesToken: deviceToken,
        },
      });
    }

    return { message: SUCCESS.LOGOUT_SUCCESS };
  }


  static async completeOnboarding(userId: string) {
    await User.findByIdAndUpdate(
      userId, { onboardingCompleted: true, }
    );

    return SUCCESS.ONBOARDING_COMPLETED;
  }

  /**
   * Self-service account deletion (required by the stores), confirmed by the password.
   *   - member/admin: their account and accesses; household log entries they
   *     triggered are kept but no longer point to them.
   *   - owner: the whole household: member accounts, packs, accesses,
   *     notifications and activities.
   * No transaction: the user document goes last, so a failure midway leaves an
   * account that can retry the deletion.
   */
  static async deleteMe(userId: string, password: unknown) {
    if (typeof password !== "string" || !password) {
      throw new AppError(USER_ERRORS.PASSWORD_REQUIRED);
    }

    const user = await User.findById(userId).select("+password");
    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }
    if (!(await bcrypt.compare(password, user.password))) {
      throw new AppError(USER_ERRORS.PASSWORD_INCORRECT);
    }

    if (user.userType !== USER_TYPE.OWNER) {
      await this.revokeAllAccess([userId]);
      await this.destroyProfileImages([user.imagePublicId]);
      await DeviceAccess.deleteMany({ userId });
      await Notification.updateMany({ userId }, { $unset: { userId: 1 } });
      if (user.ownerId) {
        await ActivityService.addActivity({
          ownerId: user.ownerId,
          type: ActivityType.DELETE_MEMBER,
          actor: { _id: user._id.toString(), name: user.name },
          targetUser: { _id: user._id.toString(), name: user.name },
        });
      }
      await User.deleteOne({ _id: userId });
      return { message: SUCCESS.ACCOUNT_DELETED };
    }

    const members = await User.find({ ownerId: userId }).select("_id imagePublicId").lean();
    const memberIds = members.map((m) => m._id.toString());
    const deviceIds = (await Device.find({ ownerId: userId }).select("_id").lean()).map((d) => d._id);

    await this.revokeAllAccess(memberIds);
    await this.destroyProfileImages([user.imagePublicId, ...members.map((m) => m.imagePublicId)]);

    await DeviceAccess.deleteMany({
      $or: [{ device: { $in: deviceIds } }, { userId: { $in: [userId, ...memberIds] } }],
    });
    await Notification.deleteMany({ "device.ownerId": userId });
    await Activity.deleteMany({ ownerId: userId });
    await Device.deleteMany({ ownerId: userId });
    await User.deleteMany({ _id: { $in: memberIds } });
    await User.deleteOne({ _id: userId });

    return { message: SUCCESS.ACCOUNT_DELETED };
  }

  /** Tells each user's app it lost access to every pack, before their tokens disappear. */
  private static async revokeAllAccess(userIds: string[]) {
    const accesses = await DeviceAccess.find({ userId: { $in: userIds } })
      .populate<{ device: { deviceId: string } | null }>("device", "deviceId")
      .lean();
    for (const id of userIds) {
      await NotificationService.sendAccessChanged(
        id,
        accesses
          .filter((a) => a.device && a.userId.toString() === id)
          .map((a) => ({ deviceId: a.device!.deviceId, accessLevel: AccessLevel.NONE }))
      );
    }
  }

  /** Best effort: a Cloudinary failure must not block the account deletion. */
  private static async destroyProfileImages(publicIds: (string | null | undefined)[]) {
    await Promise.all(
      publicIds
        .filter((id): id is string => !!id)
        .map((id) =>
          cloudinary.uploader.destroy(id).catch((err: Error) => {
            console.error("Cloudinary destroy failed:", err.message);
          })
        )
    );
  }

  static async deleteUserByAdmin(id: string) {
    const user = await User.findById(id);

    if (!user) {
      throw new AppError(USER_ERRORS.USER_NOT_FOUND);
    }

    await DeviceAccess.deleteMany({ userId: id });
    await Notification.deleteMany({ userId: id });

    if (user.userType === USER_TYPE.OWNER) {
      const packs = await Device.find({ ownerId: id }).select("_id");

      const packIds = packs.map(pack => pack._id);

      if (packIds.length > 0) {
        await DeviceAccess.deleteMany({
          packId: { $in: packIds },
        });

        await Device.deleteMany({
          ownerId: id,
        });
      }
    }

    await User.findByIdAndDelete(id);

    return {
      message: SUCCESS.USER_DELETED,
    };
  }


}