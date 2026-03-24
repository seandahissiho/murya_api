import {Genre} from "@prisma/client";
import {body} from "express-validator";

const optionalStringField = (field: string, message: string) =>
    body(field)
        .optional({nullable: true})
        .isString()
        .withMessage(message);

export const validateRegister = [
    body("email").optional({nullable: true}).isEmail().withMessage("Format d'email invalide"),
    body("password")
        .optional({nullable: true})
        .isString()
        .withMessage("Le mot de passe doit être une chaîne")
        .isLength({min: 6})
        .withMessage("Le mot de passe doit comporter au moins 6 caractères"),
    body("phone")
        .optional({nullable: true})
        .isMobilePhone("any")
        .withMessage("Format de numéro de téléphone invalide"),
    body("deviceId")
        .optional({nullable: true})
        .isString()
        .withMessage("Device ID must be a string")
        .notEmpty()
        .withMessage("Device ID must not be empty"),
    body("timezone").optional({nullable: true}).isString().withMessage("Timezone must be a string"),
];

export const validateLogin = [
    body("email").optional({nullable: true}).isEmail().withMessage("Format d'email invalide"),
    body("password")
        .optional({nullable: true})
        .isString()
        .withMessage("Le mot de passe doit être une chaîne")
        .isLength({min: 6})
        .withMessage("Le mot de passe doit comporter au moins 6 caractères"),
    body("phone")
        .optional({nullable: true})
        .isMobilePhone("any")
        .withMessage("Format de numéro de téléphone invalide"),
    body("deviceId").optional({nullable: true}).isString().withMessage("Device ID must be a string"),
    body("timezone").optional({nullable: true}).isString().withMessage("Timezone must be a string"),
];

export const validateUpdateMe = [
    optionalStringField("firstname", "Le prénom doit être une chaîne"),
    optionalStringField("lastname", "Le nom doit être une chaîne"),
    body("email").optional({nullable: true}).isEmail().withMessage("Format d'email invalide"),
    body("phone")
        .optional({nullable: true})
        .isMobilePhone("any")
        .withMessage("Format de numéro de téléphone invalide"),
    optionalStringField("avatarUrl", "L'avatar doit être une chaîne"),
    body("birthDate")
        .optional({nullable: true})
        .custom((value) => value === null || !Number.isNaN(Date.parse(String(value))))
        .withMessage("Format de date de naissance invalide"),
    body("genre")
        .optional({nullable: true})
        .isIn(Object.values(Genre))
        .withMessage("Genre invalide"),
    optionalStringField("preferredLangCode", "La langue préférée doit être une chaîne"),
    optionalStringField("timezone", "Timezone must be a string"),
];

export const validateRefresh = [
    body("refresh_token").notEmpty().withMessage("Le token de rafraîchissement est requis"),
    body("timezone").optional({nullable: true}).isString().withMessage("Timezone must be a string"),
];
