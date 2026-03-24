import checkValidationResult, {authenticateToken} from "../utils/common";
import {validateLogin, validateRefresh, validateRegister, validateUpdateMe} from "../middlewares/auth";
import * as authControllers from "../controllers/auth.controllers";


const router = require("express").Router();

router.post('/register',
    validateRegister,
    checkValidationResult,
    authControllers.register
);

router.post('/signin',
    validateLogin,
    checkValidationResult,
    authControllers.login
);

router.post('/signout',
    authenticateToken,
    authControllers.logout
);

router.post('/refresh',
    validateRefresh,
    authControllers.refresh
);

router.get('/me',
    authenticateToken,
    authControllers.retrieve
);

router.put('/me',
    authenticateToken,
    validateUpdateMe,
    checkValidationResult,
    authControllers.update
);

router.put('/me/language',
    authenticateToken,
    authControllers.updateLanguage
);
//
// router.delete('/me',
//     authenticateToken,
//     authControllers.delete
// );


export default router;
