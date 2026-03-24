import {Genre, User} from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {prisma} from "../config/db";
import {updateLoginStreak} from "./quests.services";
import {normalizeTimezone, parseBirthDateInput} from "../utils/timezone";

const SALT_ROUNDS = 10;

const ACCESS_TOKEN_EXPIRY = "8h";
const REFRESH_TOKEN_EXPIRY = "14d";

const ensureUserIsActive = (user: { isActive: boolean }) => {
    if (!user.isActive) {
        throw new Error('Votre compte n\'est pas activé');
    }
};

async function getDefaultRole() {
    const role = await prisma.role.findFirst({
        where: {name: "UNIDENTIFIED"},
    });
    if (role) {
        return role.id;
    }
    throw new Error('Default role not found');
}


// Inscription : création de l'utilisateur avec hachage du mot de passe
export const register = async (
    email?: string,
    phone?: string,
    deviceId?: string,
    rawPassword?: string,
    timezone?: string,
): Promise<{user: User; created: boolean}> => {
    if (!email && !phone && deviceId) {
        const exist = await prisma.user.findUnique({
            where: {deviceId: deviceId as string},
        });
        if (exist) {
            return {user: exist, created: false};
        }
    }

    const hash = rawPassword ? await bcrypt.hash(rawPassword, SALT_ROUNDS) : null;
    const user = await prisma.user.create({
        data: {
            // firstname,
            // lastname,
            email,
            phone,
            deviceId,
            password: hash,
            // birthDate,
            isAdmin: false, // Par défaut, l'utilisateur n'est pas admin
              isActive: true, // Par défaut, l'utilisateur est actif
              lastLogin: null, // Pas de date de dernier login à l'inscription
              avatarUrl: null, // Pas d'avatar par défaut
              timezone: normalizeTimezone(timezone),
              roleId: await getDefaultRole(), // Récupérer le rôle par défaut
          }
      });
    return {user, created: true};
};

// Connexion : validation, update lastLogin et émission d'un JWT
export const login = async (
    email?: string,
    phone?: string,
    deviceId?: string,
    rawPassword?: string,
    timezone?: string,
): Promise<{ access_token: string; refresh_token: string; user: User }> => {
    if (!email && !phone && !deviceId) {
        throw new Error('Email, téléphone ou deviceId requis pour la connexion');
    }

    const wantsDeviceLogin = !!deviceId && !rawPassword;

    let user;

    if (wantsDeviceLogin) {
        user = await prisma.user.findUnique({
            where: {deviceId: deviceId as string},
        });
        if (!user) {
            throw new Error('Identifiants invalides');
        }
    } else {
        if (!rawPassword || (!email && !phone)) {
            throw new Error('Email ou téléphone + mot de passe requis pour la connexion');
        }

        user = await prisma.user.findFirst({
            where: {
                OR: [
                    email ? {email} : undefined,
                    phone ? {phone} : undefined,
                ].filter(Boolean) as any,
            },
        });

        if (!user || !user.password) {
            throw new Error('Identifiants invalides');
        }

        const valid = await bcrypt.compare(rawPassword, user.password);
        if (!valid) {
            throw new Error('Identifiants invalides');
        }
    }

    ensureUserIsActive(user);

    const access_token = jwt.sign(
        {userId: user.id, userRole: user.roleId, isAdmin: user.isAdmin},
        process.env.JWT_SECRET as string,
        {
            expiresIn: ACCESS_TOKEN_EXPIRY,
        },
    );

    const refresh_token = jwt.sign(
        {userId: user.id, userRole: user.roleId, isAdmin: user.isAdmin},
        process.env.JWT_REFRESH_SECRET as string,
        {
            expiresIn: REFRESH_TOKEN_EXPIRY,
        },
    );

      const effectiveTimezone = normalizeTimezone(timezone ?? user.timezone);

      await prisma.user.update({
          where: {id: user.id},
          data: {
              refreshToken: refresh_token,
              lastLogin: new Date(),
              timezone: effectiveTimezone,
          },
      });

      await updateLoginStreak(user.id, effectiveTimezone);

    return {access_token, refresh_token, user}
};

// Récupération des informations de l'utilisateur
export const retrieve = async (userId: string): Promise<User | null> => {
    const user = await prisma.user.findUnique({
        where: {id: userId},
        include: {
            role: true,
            userStreaks: true,
        },
    });

    if (!user) {
        throw new Error('Utilisateur non trouvé');
    }

    return user;
}

export const refresh = async (
    refreshToken: string,
    timezone?: string,
): Promise<{ access_token: string; user: User; refresh_token: string }> => {
    const payload: any = jwt.verify(
        refreshToken,
        process.env.JWT_REFRESH_SECRET as string,
    );

    const user = await prisma.user.findUnique({
        where: {id: payload.userId},
        include: {
            role: true,
        }
    });

    if (!user || user.refreshToken !== refreshToken) {
        throw new Error('Token de rafraîchissement invalide');
    }

    ensureUserIsActive(user);

    const newAccessToken = jwt.sign(
        {userId: user.id, userRole: user.role.id, isAdmin: user.isAdmin},
        process.env.JWT_SECRET as string,
        {
            expiresIn: ACCESS_TOKEN_EXPIRY,
        },
    );

    const newRefreshToken = jwt.sign(
        {userId: user.id, userRole: user.role.id, isAdmin: user.isAdmin},
        process.env.JWT_REFRESH_SECRET as string,
        {
            expiresIn: REFRESH_TOKEN_EXPIRY,
        },
    );

    const effectiveTimezone = normalizeTimezone(timezone ?? user.timezone);

    const updatedUser = await prisma.user.update({
        where: {id: user.id},
        data: {
            refreshToken: newRefreshToken,
            lastLogin: new Date(),
            timezone: effectiveTimezone,
        },
        include: {
            role: true,
        },
    });

    return {access_token: newAccessToken, user: updatedUser, refresh_token: newRefreshToken};

}

export const logout = async (userId: string) => {
    await prisma.user.update({
        where: {id: userId},
        data: {
            refreshToken: null,
        },
    });
};

export const updateMe = async (
    userId: string,
    data: {
        firstname?: string | null;
        lastname?: string | null;
        email?: string | null;
        phone?: string | null;
        avatarUrl?: string | null;
        birthDate?: string | Date | null;
        genre?: Genre | string | null;
        preferredLangCode?: string | null;
        timezone?: string | null;
    },
): Promise<User> => {
    const updateData: any = {
        updatedById: userId,
    };

    if (data.firstname !== undefined) updateData.firstname = data.firstname;
    if (data.lastname !== undefined) updateData.lastname = data.lastname;
    if (data.email !== undefined) updateData.email = data.email;
    if (data.phone !== undefined) updateData.phone = data.phone;
    if (data.avatarUrl !== undefined) updateData.avatarUrl = data.avatarUrl;
    if (data.birthDate !== undefined) {
        updateData.birthDate = data.birthDate ? parseBirthDateInput(data.birthDate) : null;
    }
    if (data.genre !== undefined) updateData.genre = data.genre;
    if (data.preferredLangCode !== undefined) updateData.preferredLangCode = data.preferredLangCode;
    if (data.timezone !== undefined) updateData.timezone = normalizeTimezone(data.timezone);

    const user = await prisma.user.update({
        where: {id: userId},
        data: updateData,
        include: {
            role: true,
        },
    });

    return user;
};
